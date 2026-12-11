-- Small script for the SQL import option.
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  body TEXT NOT NULL,
  created_at TEXT
);
INSERT INTO notes (id, body, created_at) VALUES
  (1, 'hello; this semicolon is inside a string', '2024-05-01 09:00:00'),
  (2, 'second note', '2024-05-02 10:30:00');
