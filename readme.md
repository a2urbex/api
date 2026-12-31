![image](https://github.com/user-attachments/assets/7a9faf7f-6cdb-434d-bbc2-c41c6ce98eb9)
 

<h1 align="center"> a2urbex - Your exploration co-pilot</h1>
<p align="center">
  <a href="https://a2urbex.com" target="_blank"><img src="https://img.shields.io/website.svg?label=a2urbex&down_color=red&down_message=down&up_color=green&up_message=up&url=http%3A%2F%2Fa2urbex.com"></a>
</p>
<p align="center">
  <img src="https://img.shields.io/github/last-commit/a2urbex/api/dev">
  <img src="https://img.shields.io/github/contributors/a2urbex/api">
  <img src="https://img.shields.io/github/languages/count/a2urbex/api">
  <img src="https://img.shields.io/github/languages/code-size/a2urbex/api">
</p>

## Restore on a new server

1. Copy the server `.env` file (not in the backup: `PASSWORD_SECRET` is needed to check the passwords of the database).
2. `mysql -e 'CREATE DATABASE a2urbex CHARACTER SET utf8mb4'`
3. `gunzip -c a2urbex-<date>.sql.gz | mysql a2urbex`
4. From the API folder: `tar -xzf a2urbex-img-<date>.tar.gz`
