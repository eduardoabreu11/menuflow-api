import { pool } from "../database/database.js";

export type CreateBannerDTO = {
  restaurant_id: string;
  image_url: string;
  mobile_image_url?: string | null;
  available_weekdays?: number[];
  desktop_is_active?: boolean;
  mobile_is_active?: boolean;
};

export type UpdateBannerDTO = {
  image_url?: string;
  mobile_image_url?: string | null;
  available_weekdays?: number[];
  desktop_is_active?: boolean;
  mobile_is_active?: boolean;
};

export class BannerRepository {
  async create(data: CreateBannerDTO) {
    const result = await pool.query(
      `
      INSERT INTO banners (
        restaurant_id,
        image_url,
        mobile_image_url,
        available_weekdays,
        desktop_is_active,
        mobile_is_active
      )
      VALUES (
        $1,
        $2,
        $3,
        $4::smallint[],
        $5,
        $6
      )
      RETURNING *
      `,
      [
        data.restaurant_id,
        data.image_url,
        data.mobile_image_url ?? null,
        data.available_weekdays ?? [0, 1, 2, 3, 4, 5, 6],
        data.desktop_is_active ?? true,
        data.mobile_is_active ??
          Boolean(data.mobile_image_url),
      ],
    );

    return result.rows[0];
  }

  async createForOwner(
    data: CreateBannerDTO,
    ownerUserId: string,
  ) {
    const result = await pool.query(
      `
      INSERT INTO banners (
        restaurant_id,
        image_url,
        mobile_image_url,
        available_weekdays,
        desktop_is_active,
        mobile_is_active
      )
      SELECT
        $1,
        $2,
        $3,
        $4::smallint[],
        $5,
        $6
      WHERE EXISTS (
        SELECT 1
        FROM restaurants
        WHERE restaurants.id = $1
          AND restaurants.owner_user_id = $7
      )
      RETURNING *
      `,
      [
        data.restaurant_id,
        data.image_url,
        data.mobile_image_url ?? null,
        data.available_weekdays ?? [0, 1, 2, 3, 4, 5, 6],
        data.desktop_is_active ?? true,
        data.mobile_is_active ??
          Boolean(data.mobile_image_url),
        ownerUserId,
      ],
    );

    return result.rows[0];
  }

  async findAll() {
    const result = await pool.query(`
      SELECT *
      FROM banners
      ORDER BY created_at DESC
    `);

    return result.rows;
  }

  async findAllForOwner(ownerUserId: string) {
    const result = await pool.query(
      `
      SELECT banners.*
      FROM banners
      INNER JOIN restaurants
        ON restaurants.id = banners.restaurant_id
      WHERE restaurants.owner_user_id = $1
      ORDER BY banners.created_at DESC
      `,
      [ownerUserId],
    );

    return result.rows;
  }

  async findById(id: string) {
    const result = await pool.query(
      `
      SELECT *
      FROM banners
      WHERE id = $1
      `,
      [id],
    );

    return result.rows[0];
  }

  async findByIdForOwner(
    id: string,
    ownerUserId: string,
  ) {
    const result = await pool.query(
      `
      SELECT banners.*
      FROM banners
      INNER JOIN restaurants
        ON restaurants.id = banners.restaurant_id
      WHERE banners.id = $1
        AND restaurants.owner_user_id = $2
      `,
      [id, ownerUserId],
    );

    return result.rows[0];
  }

  async findByRestaurantId(restaurantId: string) {
    const result = await pool.query(
      `
      SELECT *
      FROM banners
      WHERE restaurant_id = $1
      ORDER BY created_at DESC
      `,
      [restaurantId],
    );

    return result.rows;
  }

  async findByRestaurantIdForOwner(
    restaurantId: string,
    ownerUserId: string,
  ) {
    const result = await pool.query(
      `
      SELECT banners.*
      FROM banners
      INNER JOIN restaurants
        ON restaurants.id = banners.restaurant_id
      WHERE banners.restaurant_id = $1
        AND restaurants.owner_user_id = $2
      ORDER BY banners.created_at DESC
      `,
      [restaurantId, ownerUserId],
    );

    return result.rows;
  }

  async findByImageUrlAndRestaurantId(
    restaurantId: string,
    imageUrl: string,
  ) {
    const result = await pool.query(
      `
      SELECT *
      FROM banners
      WHERE restaurant_id = $1
        AND TRIM(image_url) = TRIM($2)
      `,
      [restaurantId, imageUrl],
    );

    return result.rows[0];
  }

  async findByImageUrlAndRestaurantIdExceptId(
    restaurantId: string,
    imageUrl: string,
    bannerId: string,
  ) {
    const result = await pool.query(
      `
      SELECT *
      FROM banners
      WHERE restaurant_id = $1
        AND TRIM(image_url) = TRIM($2)
        AND id <> $3
      `,
      [restaurantId, imageUrl, bannerId],
    );

    return result.rows[0];
  }

  async update(id: string, data: UpdateBannerDTO) {
    const shouldUpdateMobileImage =
      data.mobile_image_url !== undefined;

    const shouldUpdateWeekdays =
      data.available_weekdays !== undefined;

    const shouldUpdateDesktopStatus =
      data.desktop_is_active !== undefined;

    const shouldUpdateMobileStatus =
      data.mobile_is_active !== undefined;

    const result = await pool.query(
      `
      UPDATE banners
      SET
        image_url =
          COALESCE($1, image_url),

        mobile_image_url =
          CASE
            WHEN $2::boolean THEN $3
            ELSE mobile_image_url
          END,

        available_weekdays =
          CASE
            WHEN $4::boolean THEN $5::smallint[]
            ELSE available_weekdays
          END,

        desktop_is_active =
          CASE
            WHEN $6::boolean THEN $7
            ELSE desktop_is_active
          END,

        mobile_is_active =
          CASE
            WHEN $8::boolean THEN $9
            ELSE mobile_is_active
          END,

        updated_at = NOW()

      WHERE id = $10
      RETURNING *
      `,
      [
        data.image_url ?? null,
        shouldUpdateMobileImage,
        data.mobile_image_url ?? null,
        shouldUpdateWeekdays,
        data.available_weekdays ?? null,
        shouldUpdateDesktopStatus,
        data.desktop_is_active ?? null,
        shouldUpdateMobileStatus,
        data.mobile_is_active ?? null,
        id,
      ],
    );

    return result.rows[0];
  }

  async updateForOwner(
    id: string,
    ownerUserId: string,
    data: UpdateBannerDTO,
  ) {
    const shouldUpdateMobileImage =
      data.mobile_image_url !== undefined;

    const shouldUpdateWeekdays =
      data.available_weekdays !== undefined;

    const shouldUpdateDesktopStatus =
      data.desktop_is_active !== undefined;

    const shouldUpdateMobileStatus =
      data.mobile_is_active !== undefined;

    const result = await pool.query(
      `
      UPDATE banners
      SET
        image_url =
          COALESCE($1, image_url),

        mobile_image_url =
          CASE
            WHEN $2::boolean THEN $3
            ELSE mobile_image_url
          END,

        available_weekdays =
          CASE
            WHEN $4::boolean THEN $5::smallint[]
            ELSE available_weekdays
          END,

        desktop_is_active =
          CASE
            WHEN $6::boolean THEN $7
            ELSE desktop_is_active
          END,

        mobile_is_active =
          CASE
            WHEN $8::boolean THEN $9
            ELSE mobile_is_active
          END,

        updated_at = NOW()

      WHERE banners.id = $10
        AND EXISTS (
          SELECT 1
          FROM restaurants
          WHERE restaurants.id = banners.restaurant_id
            AND restaurants.owner_user_id = $11
        )

      RETURNING *
      `,
      [
        data.image_url ?? null,
        shouldUpdateMobileImage,
        data.mobile_image_url ?? null,
        shouldUpdateWeekdays,
        data.available_weekdays ?? null,
        shouldUpdateDesktopStatus,
        data.desktop_is_active ?? null,
        shouldUpdateMobileStatus,
        data.mobile_is_active ?? null,
        id,
        ownerUserId,
      ],
    );

    return result.rows[0];
  }

  /*
   * Métodos antigos de status geral.
   * Mantidos temporariamente para não quebrar as rotas atuais
   * /activate e /disable durante a transição.
   */

  async activate(id: string) {
    const result = await pool.query(
      `
      UPDATE banners
      SET
        is_active = true,
        updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [id],
    );

    return result.rows[0];
  }

  async activateForOwner(
    id: string,
    ownerUserId: string,
  ) {
    const result = await pool.query(
      `
      UPDATE banners
      SET
        is_active = true,
        updated_at = NOW()
      WHERE banners.id = $1
        AND EXISTS (
          SELECT 1
          FROM restaurants
          WHERE restaurants.id = banners.restaurant_id
            AND restaurants.owner_user_id = $2
        )
      RETURNING *
      `,
      [id, ownerUserId],
    );

    return result.rows[0];
  }

  async disable(id: string) {
    const result = await pool.query(
      `
      UPDATE banners
      SET
        is_active = false,
        updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [id],
    );

    return result.rows[0];
  }

  async disableForOwner(
    id: string,
    ownerUserId: string,
  ) {
    const result = await pool.query(
      `
      UPDATE banners
      SET
        is_active = false,
        updated_at = NOW()
      WHERE banners.id = $1
        AND EXISTS (
          SELECT 1
          FROM restaurants
          WHERE restaurants.id = banners.restaurant_id
            AND restaurants.owner_user_id = $2
        )
      RETURNING *
      `,
      [id, ownerUserId],
    );

    return result.rows[0];
  }

  async delete(id: string) {
    const result = await pool.query(
      `
      DELETE FROM banners
      WHERE id = $1
      RETURNING *
      `,
      [id],
    );

    return result.rows[0];
  }

  async deleteForOwner(
    id: string,
    ownerUserId: string,
  ) {
    const result = await pool.query(
      `
      DELETE FROM banners
      USING restaurants
      WHERE banners.id = $1
        AND restaurants.id = banners.restaurant_id
        AND restaurants.owner_user_id = $2
      RETURNING banners.*
      `,
      [id, ownerUserId],
    );

    return result.rows[0];
  }
}