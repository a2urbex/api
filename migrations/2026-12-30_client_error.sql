-- Erreurs JavaScript remontées par l'app (Admin › App errors). Une ligne par erreur distincte (empreinte) :
-- le compteur, la dernière occurrence et son contexte sont mis à jour à chaque répétition. Idempotent.
CREATE TABLE IF NOT EXISTS client_error (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  fingerprint CHAR(40) NOT NULL,
  kind VARCHAR(20) NOT NULL,
  message VARCHAR(500) NOT NULL,
  source VARCHAR(300) NULL,
  stack TEXT NULL,
  count INT UNSIGNED NOT NULL DEFAULT 1,
  first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_user_id INT NULL,
  last_url VARCHAR(300) NULL,
  last_ua VARCHAR(300) NULL,
  app_version VARCHAR(20) NULL,
  standalone TINYINT(1) NOT NULL DEFAULT 0,
  resolved_at DATETIME NULL,
  UNIQUE KEY ux_client_error_fp (fingerprint),
  KEY ix_client_error_seen (resolved_at, last_seen)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
