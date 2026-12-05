-- people: everyone with a link (token). data = what their own pages may show and change (JSON).
-- imported = 1 once the Mac has them; pending sign-ups (not yet on the Mac) are never deleted by a sync.
CREATE TABLE IF NOT EXISTS people (token TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, email TEXT, data TEXT NOT NULL, imported INTEGER NOT NULL DEFAULT 0, updated TEXT);
CREATE INDEX IF NOT EXISTS people_email ON people(email);
-- events: everything a person does here, in order, for the Mac to apply (and then forget).
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, at TEXT NOT NULL);
-- config: what the Mac pushes (page wording, consent, safety principles, schedule) and sync bookkeeping.
CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- hits: sign-ups per connection in the last hour (a brake on bots).
CREATE TABLE IF NOT EXISTS hits (ip TEXT NOT NULL, at INTEGER NOT NULL);
-- live: conversations happening now (for the limit on how many at once).
CREATE TABLE IF NOT EXISTS live (token TEXT PRIMARY KEY, at INTEGER NOT NULL);
