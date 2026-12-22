"""Research worker tests against a disposable, migrated PostgreSQL (tests/local.sh).

Uses only the SYNTHETIC fixture PBF from tests/fixtures/make_pbf.py. Never the real extract.
Run: DATABASE_URL=... python tests/worker_test.py
"""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
CACHE = Path(tempfile.mkdtemp(prefix="satkar-geo-test-"))
os.environ.update(GEO_CACHE=str(CACHE), GEO_WORK=str(CACHE / "work"),
                  GEO_SOURCE_URL="synthetic-fixture://tests/fixtures/make_pbf.py")
sys.path.insert(0, str(ROOT / "geo"))
sys.path.insert(0, str(ROOT / "tests" / "fixtures"))
import psycopg  # noqa: E402
from psycopg.rows import dict_row  # noqa: E402
import make_pbf  # noqa: E402
import worker  # noqa: E402

PBF = make_pbf.build(CACHE, "2026-12-20T21:21:20Z")
(CACHE / "work").mkdir(exist_ok=True)


def db():
    return psycopg.connect(os.environ["DATABASE_URL"], autocommit=True, row_factory=dict_row)


def job(c, district="Manang", province="Gandaki Pradesh", **extra):
    cols = {"province": province, "district": district, "categories": ["Hotel", "Guesthouse", "Homestay", "Cafe"],
            "max_results": 100, "memory_limit_mb": 768, **extra}
    return c.execute(f"INSERT INTO research_jobs({','.join(cols)}) VALUES ({','.join(['%s'] * len(cols))}) RETURNING *",
                     list(cols.values())).fetchone()


def state(c, jid):
    return c.execute("SELECT * FROM research_jobs WHERE id=%s", (jid,)).fetchone()


def setting(c, key, value):
    c.execute("UPDATE settings SET value=%s::jsonb WHERE key=%s", (value, key))


class Worker(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.c = db()
        c = cls.c
        c.execute("DELETE FROM research_jobs WHERE district IN ('Manang','Mustang')")
        c.execute("DELETE FROM research_schedules")
        c.execute("UPDATE geo_crosswalk SET name_check='review' WHERE district='Manang' AND municipality IN ('Manang Ingshyang','Narpa Bhumi')")
        setting(c, "research.enabled", "false")
        setting(c, "research.min_free_disk_mb", "1")
        setting(c, "research.min_available_memory_mb", "1")
        setting(c, "research.retry_base_seconds", "60")

    @classmethod
    def tearDownClass(cls):
        setting(cls.c, "research.enabled", "false")
        cls.c.close()

    def test_1_disabled_by_default_leaves_jobs_queued(self):
        j = job(self.c)
        self.assertEqual(worker.tick(self.c), "disabled")
        self.assertEqual(state(self.c, j["id"])["state"], "queued")
        self.c.execute("DELETE FROM research_jobs WHERE id=%s", (j["id"],))

    def test_2_unreviewed_names_fail_without_retry_then_approval_completes(self):
        setting(self.c, "research.enabled", "true")
        j = job(self.c)
        self.assertEqual(worker.tick(self.c), "failed")
        s = state(self.c, j["id"])
        self.assertEqual((s["state"], s["attempts"]), ("failed", 1))
        self.assertIn("await admin review", s["error"])
        self.c.execute("UPDATE geo_crosswalk SET name_check='approved' WHERE district='Manang' AND name_check='review'")
        j = job(self.c)
        with self.assertRaises(psycopg.errors.UniqueViolation):
            job(self.c)  # one open job per district
        self.assertEqual(worker.tick(self.c), "completed")
        s = state(self.c, j["id"])
        self.assertEqual((s["state"], s["progress"]), ("completed", 100))
        self.assertEqual(s["result"]["properties"], 5)
        self.assertGreater(s["result"]["peak_rss_mib"], 0)
        active = self.c.execute("""SELECT v.source_url,v.metrics FROM geo_district_active a
            JOIN geo_versions v ON v.hash=a.version WHERE district='Manang'""").fetchone()
        self.assertTrue(active["source_url"].startswith("synthetic-fixture://"))
        self.assertEqual(active["metrics"]["province"], "Gandaki Pradesh")
        self.assertEqual(self.c.execute("SELECT count(*) n FROM geo_properties WHERE version=%s",
                                        (s["version"],)).fetchone()["n"], 5)
        self.assertTrue(self.c.execute("SELECT 1 FROM notifications WHERE title='Research completed for Manang'").fetchone())
        self.assertEqual(list((CACHE / "work").iterdir()), [], "temporary files removed")
        # Same input again: new job, same content-addressed version, unchanged.
        j2 = job(self.c)
        self.assertEqual(worker.tick(self.c), "completed")
        self.assertEqual(state(self.c, j2["id"])["result"]["load"], "unchanged")

    def test_3_child_failure_retries_with_backoff(self):
        setting(self.c, "research.enabled", "true")
        self.c.execute("UPDATE geo_crosswalk SET name_check='approved' WHERE district='Mustang' AND name_check='review'")
        j = job(self.c, district="Mustang", max_attempts=2)
        self.assertEqual(worker.tick(self.c), "retrying")
        s = state(self.c, j["id"])
        self.assertEqual((s["state"], s["attempts"]), ("queued", 1))
        self.assertIn("Relations missing", s["error"])
        delay = self.c.execute("SELECT extract(epoch FROM run_after-now()) d FROM research_jobs WHERE id=%s",
                               (j["id"],)).fetchone()["d"]
        self.assertTrue(50 < delay <= 60, delay)
        self.assertEqual(worker.tick(self.c), "idle", "backoff not yet elapsed")
        self.c.execute("UPDATE research_jobs SET run_after=now() WHERE id=%s", (j["id"],))
        self.assertEqual(worker.tick(self.c), "failed")
        self.assertEqual(state(self.c, j["id"])["attempts"], 2)

    def test_4_cancel_pause_and_memory_limit(self):
        j = job(self.c, control="cancel")
        worker.take(self.c)
        self.assertEqual(state(self.c, j["id"])["state"], "cancelled")
        j = job(self.c)
        self.c.execute("UPDATE research_jobs SET state='running',control='pause' WHERE id=%s", (j["id"],))
        (CACHE / "work" / str(j["id"])).mkdir(parents=True, exist_ok=True)
        control, _, _ = worker.run_child(self.c, state(self.c, j["id"]), [sys.executable, "-c", "import time; time.sleep(30)"])
        self.assertEqual(control, "pause")
        self.c.execute("UPDATE research_jobs SET control=NULL,memory_limit_mb=256 WHERE id=%s", (j["id"],))
        hog = "b=bytearray(400*1024*1024)\nfor i in range(0,len(b),4096): b[i]=1\nimport time; time.sleep(30)"
        with self.assertRaisesRegex(RuntimeError, "memory limit exceeded"):
            worker.run_child(self.c, state(self.c, j["id"]), [sys.executable, "-c", hog])
        self.c.execute("DELETE FROM research_jobs WHERE id=%s", (j["id"],))
        subprocess.run(["rm", "-rf", str(CACHE / "work" / str(j["id"]))], check=False)

    def test_5_restart_recovery_refunds_attempt(self):
        j = job(self.c)
        self.c.execute("""UPDATE research_jobs SET state='running',attempts=1,
            heartbeat_at=now()-interval '10 minutes' WHERE id=%s""", (j["id"],))
        self.assertEqual(worker.recover(self.c), 1)
        s = state(self.c, j["id"])
        self.assertEqual((s["state"], s["attempts"]), ("queued", 0))
        title = self.c.execute("SELECT title FROM notifications ORDER BY id DESC LIMIT 1").fetchone()["title"]
        self.assertEqual(title, "Research for Manang recovered")
        self.c.execute("DELETE FROM research_jobs WHERE id=%s", (j["id"],))

    def test_6_schedule_runs_districts_sequentially(self):
        setting(self.c, "research.enabled", "true")
        self.c.execute("DELETE FROM research_jobs WHERE state IN ('queued','running','paused')")
        sid = self.c.execute("""INSERT INTO research_schedules(name,districts,categories,max_results,interval_hours,enabled)
            VALUES ('fixture','{Manang,Mustang}','{Hotel}',50,24,true) RETURNING id""").fetchone()["id"]
        self.assertEqual(worker.tick(self.c), "completed")  # Manang queued and processed
        jobs = self.c.execute("SELECT district,state FROM research_jobs WHERE schedule_id=%s", (sid,)).fetchall()
        self.assertEqual([(r["district"], r["state"]) for r in jobs], [("Manang", "completed")])
        self.assertIn(worker.tick(self.c), {"failed", "retrying"})  # Mustang (fixture lacks it)
        self.c.execute("UPDATE research_jobs SET state='failed' WHERE schedule_id=%s AND state='queued'", (sid,))
        worker.tick(self.c)  # end of list: cycle closes and waits for the interval
        s = self.c.execute("SELECT * FROM research_schedules WHERE id=%s", (sid,)).fetchone()
        self.assertEqual(s["position"], 0)
        hours = self.c.execute("SELECT extract(epoch FROM next_run_at-now())/3600 h FROM research_schedules WHERE id=%s",
                               (sid,)).fetchone()["h"]
        self.assertTrue(23.9 < hours <= 24)
        self.c.execute("UPDATE research_schedules SET enabled=false WHERE id=%s", (sid,))

    def test_7_waits_when_resources_are_short(self):
        setting(self.c, "research.enabled", "true")
        setting(self.c, "research.min_free_disk_mb", "999999999")
        j = job(self.c)
        self.assertEqual(worker.tick(self.c), "waiting")
        s = state(self.c, j["id"])
        self.assertEqual(s["state"], "queued")
        self.assertIn("free disk", s["step"])
        setting(self.c, "research.min_free_disk_mb", "1")
        self.c.execute("DELETE FROM research_jobs WHERE id=%s", (j["id"],))
        setting(self.c, "research.enabled", "false")


if __name__ == "__main__":
    result = unittest.main(exit=False, verbosity=1).result
    subprocess.run(["rm", "-rf", str(CACHE)], check=False)
    sys.exit(not result.wasSuccessful())
