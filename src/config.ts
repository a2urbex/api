const mysql = {
  host: process.env.MYSQL_HOST || `localhost`,
  user: process.env.MYSQL_USER || `root`,
  password: process.env.MYSQL_PASSWORD || `root`,
  database: process.env.MYSQL_DB || `urbex`,
  port: process.env.MYSQL_PORT ? parseInt(process.env.MYSQL_PORT) : 3306,
  connectionLimit: process.env.MYSQL_CON_LIMIT ? parseInt(process.env.MYSQL_CON_LIMIT) : 10,
}

export default {
  port: process.env.PORT,
  mysql: mysql,
  frontUrl: process.env.FRONT_URL as string,
  production: process.env.NODE_ENV === 'production',
  // Origines autorisées (CORS) : liste séparée par des virgules, sinon FRONT_URL
  corsOrigins: (process.env.CORS_ORIGINS || process.env.FRONT_URL || '').split(',').map((v) => v.trim()).filter(Boolean),
  apiUrl: process.env.API_URL as string,
  forgotPasswordUrl: process.env.FORGOT_PASSWORD_URL as string,

  password: {
    secret: process.env.PASSWORD_SECRET,
    salt: process.env.PASSWORD_SALT ? parseInt(process.env.PASSWORD_SALT) : 10,
  },
  jwtSecret: process.env.JWT_SECRET as string,
  // Calcul de trajet : serveur public d'OSRM par défaut (usage non commercial), ou le nôtre
  osrmUrl: process.env.OSRM_URL || 'https://router.project-osrm.org',
  flickrApiKey: process.env.FLICKR_API_KEY || '',
  vapid: {
    publicKey: process.env.VAPID_PUBLIC_KEY || '',
    privateKey: process.env.VAPID_PRIVATE_KEY || '',
    subject: process.env.VAPID_SUBJECT || 'mailto:admin@a2urbex.com',
  },
  pageSize: process.env.PAGE_SIZE ? parseInt(process.env.PAGE_SIZE) : 50,
  encryption: {
    method: process.env.ENCRYPT_METHOD,
    iv: process.env.IV_SECRET,
    location: process.env.LOCATION_SECRET,
    favorite: process.env.FAVORITE_SECRET,
    user: process.env.USER_SECRET,
  },

  path: {
    location: process.env.LOCATION_IMAGE_PATH as string,
    user: process.env.USER_IMAGE_PATH as string,
    mail: process.env.MAIL_HTML_PATH as string,
  },

  mail: {
    service: process.env.MAIL_SERVICE,
    host: process.env.MAIL_HOST,
    port: process.env.MAIL_PORT,
    user: process.env.MAIL_USER,
    password: process.env.MAIL_PASSWORD,
  },

  pinterest: {
    url: process.env.PINTEREST_URL as string,
    boardId: process.env.PINTEREST_BOARD_ID as string,
    boardUrl: process.env.PINTEREST_BOARD_URL as string,
    fetchBaseUrl: process.env.PINTEREST_FETCH_BASE_URL as string,
    email: process.env.PINTEREST_EMAIL as string,
    password: process.env.PINTEREST_PASSWORD as string,
  },

  selenium: {
    chromeBinaryPath: process.env.CHROME_BINARY_PATH,
    chromedriverPath: process.env.CHROMEDRIVER_PATH,
  },
}
