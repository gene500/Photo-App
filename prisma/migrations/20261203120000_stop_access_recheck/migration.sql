-- Some finished off-road lookups saved a wrong answer: road ends on motorways or gated roads, a straight line counted as the walk, and tunnels counted as roads (saved as "no access").
-- Clear the "finished" mark on road-end stops and on stops finished with no access point, so the app looks them up once more on the next open.
-- Only that mark changes: a saved road end stays on the stop until the new answer replaces it. Parking-lot stops and stops never resolved are untouched.
UPDATE "Stop" SET "accessResolvedAt" = NULL WHERE "accessResolvedAt" IS NOT NULL AND ("accessKind" = 'road-end' OR "accessLat" IS NULL);
