-- Révocation des sessions : chaque jeton porte la version de session du compte (tv).
-- Un changement ou une réinitialisation de mot de passe l'incrémente : tous les anciens jetons deviennent invalides.
-- Les jetons émis avant cette migration (sans tv) valent 0 et restent valides jusqu'au prochain changement. Idempotent.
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

CALL a2_add_column('user', 'token_version', 'INT UNSIGNED NOT NULL DEFAULT 0');

DROP PROCEDURE IF EXISTS a2_add_column;
