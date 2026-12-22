"""Research worker: district preprocessing jobs from PostgreSQL, one at a time.

  python geo/worker.py            run until SIGTERM
  python geo/worker.py --once     process at most one due job (tests, cron)

Queue semantics (table research_jobs, see db/004_platform.sql):
- Highest priority first, then oldest run_after. One open job per district (unique index).
- Nothing runs while settings research.enabled is false (the default). Jobs stay queued.
- Retries: failed attempts are re-queued with exponential backoff
  (research.retry_base_seconds * 2^(attempt-1)) until max_attempts.
- Pause/cancel: the API sets control; the worker stops the child process within ~1 s.
  A paused job restarts from the beginning when resumed (preprocessing passes are
  not resumable mid-file; a district takes about a minute).
- Recovery: on start, and whenever a heartbeat is older than 2 minutes, running jobs
  are re-queued without consuming an attempt.
- Resources: each job runs in a child process whose RSS is sampled every 0.5 s and
  killed above the job's memory_limit_mb (the container limit is the hard backstop).
  Jobs wait while free disk or available memory is below the configured minimums.
- Schedules: an enabled schedule enqueues its districts one after another; the next
  district is queued only after the previous job of that schedule has finished.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

sys.path.insert(0, str(Path(__file__).resolve().parent))
from download import acquire, checksum, verify  # noqa: E402
import load  # noqa: E402

HERE = Path(__file__).resolve().parent
CACHE = Path(os.environ.get("GEO_CACHE", "/cache"))
WORK = Path(os.environ.get("GEO_WORK", str(CACHE / "work")))
POLL = float(os.environ.get("GEO_POLL_SECONDS", "10"))
SOURCE_URL = os.environ.get("GEO_SOURCE_URL", "https://download.geofabrik.de/asia/nepal-latest.osm.pbf")
STALE = "2 minutes"
PROGRESS = {"verified": 10, "relations": 15, "boundary ways": 25, "boundary nodes": 40,
            "tagged nodes": 55, "tagged ways": 65, "way nodes": 85}
stopping = False


class Stop(Exception):
    """Raised inside a job when the worker is shutting down."""


def settings(db):
    return {r["key"]: r["value"] for r in db.execute("SELECT key,value FROM settings").fetchall()}


def notify(db, level, title, body="", link=None, audience="sales"):
    db.execute("INSERT INTO notifications(level,title,body,link,audience) VALUES (%s,%s,%s,%s,%s)",
               (level, title, body[:2000], link, audience))


def heartbeat(db, state, job=None, extra=None):
    db.execute("""INSERT INTO worker_status(name,heartbeat_at,detail) VALUES ('maps',now(),%s)
                  ON CONFLICT(name) DO UPDATE SET heartbeat_at=now(),detail=excluded.detail""",
               (Jsonb({"state": state, "job": job, "pid": os.getpid(), **(extra or {})}),))


def recover(db, all_running=False):
    """Re-queue running jobs whose worker vanished. Attempts are refunded."""
    rows = db.execute(f"""UPDATE research_jobs SET state='queued',attempts=greatest(attempts-1,0),
        step='recovered after worker restart',heartbeat_at=NULL,run_after=now(),progress=0
        WHERE state='running' AND ({'true' if all_running else 'false'}
              OR heartbeat_at IS NULL OR heartbeat_at < now() - interval '{STALE}')
        RETURNING id,district""").fetchall()
    for row in rows:
        notify(db, "warning", f"Research for {row['district']} recovered", "The job was re-queued after a restart.")
    return len(rows)


def schedule(db):
    """Queue the next district of each due schedule, sequentially."""
    due = db.execute("""SELECT * FROM research_schedules s WHERE enabled AND next_run_at<=now()
        AND NOT EXISTS (SELECT 1 FROM research_jobs j WHERE j.schedule_id=s.id
                        AND j.state IN ('queued','running','paused'))
        ORDER BY priority DESC, next_run_at FOR UPDATE SKIP LOCKED""").fetchall()
    for s in due:
        districts = s["districts"]
        if s["position"] >= len(districts):
            db.execute("""UPDATE research_schedules SET position=0,last_run_at=now(),
                          next_run_at=now()+make_interval(hours=>interval_hours) WHERE id=%s""", (s["id"],))
            continue
        district = districts[s["position"]]
        province = db.execute("SELECT province FROM locations WHERE district=%s LIMIT 1", (district,)).fetchone()
        limit = int(settings(db).get("research.memory_limit_mb", 768))
        inserted = province and db.execute("""INSERT INTO research_jobs(province,district,categories,max_results,
            memory_limit_mb,priority,schedule_id,step) VALUES (%s,%s,%s,%s,%s,%s,%s,'scheduled')
            ON CONFLICT DO NOTHING RETURNING id""",
            (province["province"], district, s["categories"], s["max_results"], limit,
             s["priority"], s["id"])).fetchone()
        if inserted or not province:
            # Unknown districts are skipped; a district with another open job is retried next tick.
            db.execute("UPDATE research_schedules SET position=position+1 WHERE id=%s", (s["id"],))


def crosswalk(db, district):
    rows = db.execute("""SELECT l.province,l.municipality,c.relation,c.osm_name,c.name_check,c.district_relation
        FROM locations l LEFT JOIN geo_crosswalk c USING(province,district,municipality)
        WHERE l.district=%s ORDER BY l.municipality""", (district,)).fetchall()
    if not rows:
        raise Unsupported(f"{district} is not a Nepal district in the locations table")
    missing = [r["municipality"] for r in rows if r["relation"] is None]
    if missing:
        raise Unsupported(f"No boundary relation for {len(missing)} municipalities: {', '.join(missing[:5])}")
    review = [r["municipality"] for r in rows if r["name_check"] == "review"]
    if review:
        raise Unsupported(f"Municipality names await admin review: {', '.join(review[:5])}")
    return {"province": rows[0]["province"], "district": district, "relation": rows[0]["district_relation"],
            "municipalities": [{"name": r["municipality"], "relation": r["relation"],
                                "osm_name": r["osm_name"]} for r in rows]}


class Unsupported(Exception):
    """Configuration problem that retries cannot fix."""


def extract(db, conf):
    """A verified Nepal extract in the cache, downloading only if allowed."""
    if conf.get("research.allow_download") is True:
        md5 = checksum()
        return acquire(CACHE, md5)[0], md5
    candidates = sorted(CACHE.glob("[0-9a-f]" * 32 + ".osm.pbf"), key=lambda p: p.stat().st_mtime, reverse=True)
    for path in candidates:
        md5 = path.name.split(".")[0]
        try:
            verify(path, md5)
            return path, md5
        except ValueError:
            continue
    raise Unsupported("No verified Nepal extract in the cache. Enable research.allow_download in Settings "
                      "or place a Geofabrik file named <md5>.osm.pbf in the map cache volume.")


def resources(conf):
    CACHE.mkdir(parents=True, exist_ok=True)
    free_mb = shutil.disk_usage(CACHE).free // (1 << 20)
    avail_mb = None
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                avail_mb = int(line.split()[1]) // 1024
    except OSError:
        pass
    need_disk = int(conf.get("research.min_free_disk_mb", 2048))
    need_mem = int(conf.get("research.min_available_memory_mb", 900))
    problems = []
    if free_mb < need_disk:
        problems.append(f"free disk {free_mb} MiB < {need_disk} MiB")
    if avail_mb is not None and avail_mb < need_mem:
        problems.append(f"available memory {avail_mb} MiB < {need_mem} MiB")
    return problems, {"free_disk_mb": free_mb, "available_memory_mb": avail_mb}


def rss_mib(pid):
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) / 1024
    except OSError:
        return 0
    return 0


def run_child(db, job, cmd):
    """Run preprocessing; enforce memory, honour pause/cancel and shutdown."""
    started = time.monotonic()
    log = (WORK / str(job["id"]) / "child.log").open("w+")
    child = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=log,
                             env={**os.environ, "OSMIUM_POOL_THREADS": "2", "OPENBLAS_NUM_THREADS": "1"})
    peak, last_beat, seen = 0.0, 0.0, 0
    try:
        while child.poll() is None:
            peak = max(peak, rss_mib(child.pid))
            if peak > job["memory_limit_mb"]:
                child.kill()
                raise RuntimeError(f"memory limit exceeded ({peak:.0f} MiB > {job['memory_limit_mb']} MiB)")
            if stopping:
                child.kill()
                raise Stop()
            if time.monotonic() - last_beat >= 1:
                last_beat = time.monotonic()
                log.seek(seen)
                step = None
                for line in log.read().splitlines():
                    try:
                        step = json.loads(line).get("step") or step
                    except ValueError:
                        pass
                seen = log.tell()
                row = db.execute("""UPDATE research_jobs SET heartbeat_at=now(),
                    progress=coalesce(%s,progress),step=coalesce(%s,step),
                    result=result||%s WHERE id=%s RETURNING control""",
                    (PROGRESS.get(step), step, Jsonb({"peak_rss_mib": round(peak, 1)}), job["id"])).fetchone()
                heartbeat(db, "running", str(job["id"]), {"rss_mib": round(peak, 1)})
                if row and row["control"]:
                    child.kill()
                    return row["control"], peak, time.monotonic() - started
            time.sleep(0.5)
        if child.returncode != 0:
            log.seek(0)
            tail = [l for l in log.read().splitlines() if l.strip()][-1:] or ["no output"]
            raise RuntimeError(f"preprocessing exited {child.returncode}: {tail[0][:300]}")
        return None, peak, time.monotonic() - started
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        log.close()


def process(db, job, conf):
    workdir = WORK / str(job["id"])
    shutil.rmtree(workdir, ignore_errors=True)
    workdir.mkdir(parents=True)
    try:
        cw = crosswalk(db, job["district"])
        pbf, md5 = extract(db, conf)
        (workdir / "crosswalk.json").write_text(json.dumps(cw))
        cmd = [sys.executable, str(HERE / "district.py"), str(pbf), str(workdir / "out"),
               "--crosswalk", str(workdir / "crosswalk.json"), "--md5", md5,
               "--categories", ",".join(job["categories"]), "--max-results", str(job["max_results"]),
               "--source-url", SOURCE_URL]
        control, peak, seconds = run_child(db, job, cmd)
        if control:
            state = "paused" if control == "pause" else "cancelled"
            db.execute("""UPDATE research_jobs SET state=%s,control=NULL,attempts=greatest(attempts-1,0),
                step=%s,heartbeat_at=NULL,finished_at=CASE WHEN %s='cancelled' THEN now() END WHERE id=%s""",
                       (state, state + " by administrator", state, job["id"]))
            return state
        db.execute("UPDATE research_jobs SET progress=95,step='loading dataset' WHERE id=%s", (job["id"],))
        summary = load.activate(db, workdir / "out", locked=True)
        manifest = json.loads(next((workdir / "out").glob("*-manifest.json")).read_text())
        result = {"properties": manifest["results"], "found": manifest["found"],
                  "truncated": manifest["truncated"], "by_category": manifest["by_category"],
                  "by_municipality": manifest["by_municipality"], "snapshot": manifest["snapshot"],
                  "seconds": round(seconds, 1), "peak_rss_mib": round(peak, 1),
                  "load": summary["status"], "added": summary["added"], "removed": summary["removed"],
                  "changed": summary["changed"]}
        db.execute("""UPDATE research_jobs SET state='completed',progress=100,step='completed',control=NULL,
            finished_at=now(),heartbeat_at=now(),version=%s,result=%s,error=NULL WHERE id=%s""",
                   (summary["version"], Jsonb(result), job["id"]))
        notify(db, "success", f"Research completed for {job['district']}",
               f"{result['properties']} properties, {result['added']} new, peak {result['peak_rss_mib']} MiB.",
               "#/research")
        return "completed"
    except Stop:
        db.execute("""UPDATE research_jobs SET state='queued',attempts=greatest(attempts-1,0),
            step='re-queued at worker shutdown',heartbeat_at=NULL WHERE id=%s""", (job["id"],))
        raise
    except Exception as exc:  # noqa: BLE001 - every failure is recorded on the job
        final = isinstance(exc, Unsupported) or job["attempts"] >= job["max_attempts"]
        base = int(conf.get("research.retry_base_seconds", 60))
        delay = base * 2 ** max(job["attempts"] - 1, 0)
        message = str(exc)[:500] or type(exc).__name__
        db.execute("""UPDATE research_jobs SET state=%s,error=%s,step=%s,heartbeat_at=NULL,
            finished_at=CASE WHEN %s THEN now() END,run_after=now()+make_interval(secs=>%s) WHERE id=%s""",
                   ("failed" if final else "queued", message,
                    "failed" if final else f"retry {job['attempts']} of {job['max_attempts']} in {delay}s",
                    final, delay, job["id"]))
        if final:
            notify(db, "error", f"Research failed for {job['district']}", message, "#/research")
        return "failed" if final else "retrying"
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def take(db):
    with db.transaction():
        job = db.execute("""SELECT * FROM research_jobs WHERE state='queued' AND run_after<=now()
            ORDER BY priority DESC, run_after, created_at FOR UPDATE SKIP LOCKED LIMIT 1""").fetchone()
        if not job:
            return None
        if job["control"] == "cancel":
            db.execute("UPDATE research_jobs SET state='cancelled',control=NULL,finished_at=now() WHERE id=%s",
                       (job["id"],))
            return None
        return db.execute("""UPDATE research_jobs SET state='running',attempts=attempts+1,started_at=now(),
            heartbeat_at=now(),progress=5,step='starting',error=NULL WHERE id=%s RETURNING *""",
                          (job["id"],)).fetchone()


def tick(db):
    """One scheduling + processing round. Returns what happened."""
    recover(db)
    conf = settings(db)
    if conf.get("research.enabled") is not True:
        heartbeat(db, "disabled")
        return "disabled"
    with db.transaction():
        schedule(db)
    problems, measured = resources(conf)
    if problems:
        db.execute("""UPDATE research_jobs SET step=%s WHERE state='queued' AND run_after<=now()""",
                   ("waiting for resources: " + "; ".join(problems),))
        heartbeat(db, "waiting", extra=measured)
        return "waiting"
    if not db.execute("SELECT pg_try_advisory_lock(%s) AS ok", (load.LOCK,)).fetchone()["ok"]:
        heartbeat(db, "locked")
        return "locked"
    try:
        job = take(db)
        if not job:
            heartbeat(db, "idle", extra=measured)
            return "idle"
        heartbeat(db, "running", str(job["id"]))
        return process(db, job, conf)
    finally:
        db.execute("SELECT pg_advisory_unlock(%s)", (load.LOCK,))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()

    def stop(*_):
        global stopping
        stopping = True
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    WORK.mkdir(parents=True, exist_ok=True)
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True, row_factory=dict_row) as db:
        recover(db, all_running=True)
        # Remove temporary directories from interrupted runs.
        for leftover in WORK.iterdir():
            shutil.rmtree(leftover, ignore_errors=True) if leftover.is_dir() else leftover.unlink()
        while not stopping:
            try:
                outcome = tick(db)
            except Stop:
                break
            print(json.dumps({"tick": outcome, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}),
                  flush=True)
            if args.once:
                break
            if outcome in {"idle", "disabled", "waiting", "locked"}:
                for _ in range(int(POLL * 2)):
                    if stopping:
                        break
                    time.sleep(0.5)
        heartbeat(db, "stopped")


if __name__ == "__main__":
    main()
