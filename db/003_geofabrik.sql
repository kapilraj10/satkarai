-- Immutable snapshots. Only the singleton pointer changes on activation.
CREATE TABLE geo_versions(
 hash text PRIMARY KEY CHECK(hash ~ '^[0-9a-f]{64}$'),
 md5 text NOT NULL, source_url text NOT NULL, snapshot timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), metrics jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE geo_active(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 version text NOT NULL REFERENCES geo_versions
);
CREATE TABLE geo_history(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 started timestamptz NOT NULL DEFAULT now(), finished timestamptz,
 operation text NOT NULL, previous text REFERENCES geo_versions, version text REFERENCES geo_versions,
 status text NOT NULL, detail jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE geo_boundaries(
 version text REFERENCES geo_versions, location_id int REFERENCES locations,
 relation bigint NOT NULL, district_relation bigint NOT NULL, geometry jsonb NOT NULL, extent box NOT NULL,
 PRIMARY KEY(version,location_id), UNIQUE(version,relation)
);
CREATE TABLE geo_properties(
 version text NOT NULL, location_id int NOT NULL,
 osm_type text CHECK(osm_type IN ('node','way','relation')),
 osm_id bigint CHECK(osm_id>0), name text NOT NULL, address text,
 category text NOT NULL CHECK(category IN ('Hotel','Resort','Guesthouse','Homestay','Lodge','Restaurant','Cafe')),
 longitude double precision NOT NULL CHECK(longitude BETWEEN 80 AND 89),
 latitude double precision NOT NULL CHECK(latitude BETWEEN 26 AND 31),
 verification text NOT NULL DEFAULT 'unverified' CHECK(verification='unverified'),
 PRIMARY KEY(version,osm_type,osm_id),
 FOREIGN KEY(version,location_id) REFERENCES geo_boundaries
);
CREATE INDEX geo_region_category ON geo_properties(version,location_id,category);
CREATE INDEX geo_point ON geo_properties USING gist(point(longitude,latitude));
CREATE INDEX geo_location ON locations(district,municipality);
ALTER TABLE discovery_jobs ADD COLUMN dataset_version text REFERENCES geo_versions;
ALTER TABLE discovery_jobs ADD COLUMN match_count integer;
ALTER TABLE discovery_results ADD COLUMN longitude double precision, ADD COLUMN latitude double precision;
ALTER TABLE lead_sources ADD COLUMN longitude double precision, ADD COLUMN latitude double precision,
 ADD COLUMN dataset_version text REFERENCES geo_versions;
INSERT INTO discovery_providers(id,kind,terms,approval,enabled,daily_limit)
VALUES ('geofabrik-nepal','geofabrik','https://www.openstreetmap.org/copyright','odbl-1.0',true,100);
