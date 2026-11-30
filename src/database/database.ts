import dotenv from "dotenv";
import { Pool } from "pg";

dotenv.config();

export const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

pool
  .connect()
  .then((client) => {
    client.release();
    console.log("🟢 PostgreSQL conectado");
  })
  .catch((error) => {
    console.error("🔴 Erro ao conectar ao PostgreSQL:", error);
  });