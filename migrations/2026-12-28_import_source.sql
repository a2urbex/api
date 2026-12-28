-- Source choisie pour un import KML / KMZ (historique des imports). Idempotent.
DROP PROCEDURE IF EXISTS a2_add_column;
DELIMITER //
CREATE PROCEDURE a2_add_column(IN tbl VARCHAR(64), IN col VARCHAR(64), IN def TEXT)
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = tbl AND COLUMN_NAME = col) THEN
    SET @s = CONCAT('ALTER TABLE `', tbl, '` ADD COLUMN `', col, '` ', def, ', ALGORITHM=INPLACE, LOCK=NONE');
    PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
  END IF;
END //
DELIMITER ;

CALL a2_add_column('import_job', 'source_id', 'INT NULL');
-- déjà présente dans l'ancienne base ; ajoutée si elle manque (profil privé)
CALL a2_add_column('user', 'is_private', 'TINYINT NULL');

DROP PROCEDURE IF EXISTS a2_add_column;
