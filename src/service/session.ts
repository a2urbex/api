import jwt from 'jsonwebtoken'
import config from 'config'

// Jeton de session : tv = version de session du compte au moment de l'émission (voir service/roles, currentSession)
export const createJwt = (id: number, email: string, roles: string[] = [], duration: number = 3600, tv: number = 0) =>
  jwt.sign({ id, email, roles, tv }, config.jwtSecret, { expiresIn: duration })
