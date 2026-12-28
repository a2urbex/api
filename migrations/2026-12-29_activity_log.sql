-- Journal d'activité (Admin › Activity) : connexions, inscriptions, spots, statuts, notes, listes, amis,
-- actions d'admin. Une ligne par action ; target_label garde le nom au moment de l'action (lisible même
-- après une suppression). Idempotent : la reprise de l'historique ne se fait qu'à la création de la table.
CREATE TABLE IF NOT EXISTS activity_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  user_id INT NULL,
  action VARCHAR(40) NOT NULL,
  target_type VARCHAR(20) NULL,
  target_id INT NULL,
  target_label VARCHAR(255) NULL,
  meta TEXT NULL,
  ip VARCHAR(45) NULL,
  KEY ix_activity_date (created_at),
  KEY ix_activity_user (user_id, created_at),
  KEY ix_activity_action (action, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Historique déjà en base (une seule fois, table encore vide) :
-- spots ajoutés à la main (pas les imports), statuts posés, notes écrites
DROP PROCEDURE IF EXISTS a2_activity_backfill;
DELIMITER //
CREATE PROCEDURE a2_activity_backfill()
BEGIN
  IF NOT EXISTS (SELECT 1 FROM activity_log LIMIT 1) THEN
    INSERT INTO activity_log (created_at, user_id, action, target_type, target_id, target_label, meta)
      SELECT l.date_add, l.user_id, 'location_add', 'location', l.id, LEFT(l.name, 255), '{"history":true}'
      FROM location l
      WHERE l.date_add IS NOT NULL AND l.user_id IS NOT NULL AND (l.source IS NULL OR l.source = '');
    INSERT INTO activity_log (created_at, user_id, action, target_type, target_id, target_label, meta)
      SELECT v.created_at, v.user_id, 'location_status', 'location', v.location_id, LEFT(l.name, 255),
        CONCAT('{"history":true,"status":"', v.status, '"',
          IF(v.rating IS NULL, '', CONCAT(',"rating":"', v.rating, '"')),
          IF(v.invalid_reason IS NULL, '', CONCAT(',"reason":"', v.invalid_reason, '"')), '}')
      FROM location_visit v JOIN location l ON l.id = v.location_id
      WHERE v.created_at IS NOT NULL;
    INSERT INTO activity_log (created_at, user_id, action, target_type, target_id, target_label, meta)
      SELECT n.updated_at, n.user_id, 'note_save', 'location', n.location_id, LEFT(l.name, 255), '{"history":true}'
      FROM location_note n JOIN location l ON l.id = n.location_id;
  END IF;
END //
DELIMITER ;
CALL a2_activity_backfill();
DROP PROCEDURE IF EXISTS a2_activity_backfill;
