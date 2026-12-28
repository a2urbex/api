-- Fil d'activité des amis : les points ajoutés par une personne sont lus par (user_id, date_add).
-- location_visit a déjà ix_visit_user (user_id, created_at). Idempotent.
DROP PROCEDURE IF EXISTS a2_add_index;
DELIMITER //
CREATE PROCEDURE a2_add_index(IN tbl VARCHAR(64), IN idx VARCHAR(64), IN cols TEXT)
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = tbl AND INDEX_NAME = idx) THEN
    SET @s = CONCAT('ALTER TABLE `', tbl, '` ADD INDEX `', idx, '` (', cols, '), ALGORITHM=INPLACE, LOCK=NONE');
    PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
  END IF;
END //
DELIMITER ;

CALL a2_add_index('location', 'ix_location_user_date', '`user_id`, `date_add`');

DROP PROCEDURE IF EXISTS a2_add_index;
