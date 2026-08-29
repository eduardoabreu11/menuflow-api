import { pool } from "../database/database.js";

import type { PoolClient } from "pg";

export type CreateCategoryDTO = {
  restaurant_id: string;
  name: string;
  emoji?: string | null;
  sort_order?: number;
  available_weekdays?: number[];
};

export type UpdateCategoryDTO = {
  name?: string;
  emoji?: string | null;
  sort_order?: number;
  available_weekdays?: number[];
};

export class CategoryRepository {
  private async lockRestaurant(
    client: PoolClient,
    restaurantId: string,
    ownerUserId?: string,
  ) {
    if (ownerUserId) {
      const result = await client.query(
        `
        SELECT id
        FROM restaurants
        WHERE id = $1
          AND owner_user_id = $2
        FOR UPDATE
        `,
        [restaurantId, ownerUserId],
      );

      return (result.rowCount ?? 0) > 0;
    }

    const result = await client.query(
      `
      SELECT id
      FROM restaurants
      WHERE id = $1
      FOR UPDATE
      `,
      [restaurantId],
    );

    return (result.rowCount ?? 0) > 0;
  }

  private async createWithReorder(
    client: PoolClient,
    data: CreateCategoryDTO,
  ) {
    const sortOrder = data.sort_order ?? 0;

    // 0 = sem ordem.
    // Se for maior que 0, abre espaço para a nova categoria.
    if (sortOrder > 0) {
      await client.query(
        `
        UPDATE categories
        SET
          sort_order = sort_order + 1,
          updated_at = NOW()
        WHERE restaurant_id = $1
          AND sort_order > 0
          AND sort_order >= $2
        `,
        [data.restaurant_id, sortOrder],
      );
    }

    const availableWeekdays =
      data.available_weekdays ?? [0, 1, 2, 3, 4, 5, 6];

    const result = await client.query(
      `
      INSERT INTO categories (
        restaurant_id,
        name,
        emoji,
        sort_order,
        available_weekdays
      )
      VALUES ($1, $2, $3, $4, $5::smallint[])
      RETURNING *
      `,
      [
        data.restaurant_id,
        data.name,
        data.emoji ?? null,
        sortOrder,
        availableWeekdays,
      ],
    );

    return result.rows[0];
  }

  async create(data: CreateCategoryDTO) {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const restaurantExists = await this.lockRestaurant(
        client,
        data.restaurant_id,
      );

      if (!restaurantExists) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const category = await this.createWithReorder(client, data);

      await client.query("COMMIT");

      return category;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createForOwner(
    data: CreateCategoryDTO,
    ownerUserId: string,
  ) {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const hasAccess = await this.lockRestaurant(
        client,
        data.restaurant_id,
        ownerUserId,
      );

      if (!hasAccess) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const category = await this.createWithReorder(client, data);

      await client.query("COMMIT");

      return category;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async findAll() {
    const result = await pool.query(`
      SELECT
        categories.*,
        (
          SELECT COUNT(*)::int
          FROM products
          WHERE products.category_id = categories.id
        ) AS products_count
      FROM categories
      ORDER BY
        CASE
          WHEN categories.sort_order = 0 THEN 999999
          ELSE categories.sort_order
        END ASC,
        categories.created_at ASC
    `);

    return result.rows;
  }

  async findAllForOwner(ownerUserId: string) {
    const result = await pool.query(
      `
      SELECT
        categories.*,
        (
          SELECT COUNT(*)::int
          FROM products
          WHERE products.category_id = categories.id
        ) AS products_count
      FROM categories
      INNER JOIN restaurants
        ON restaurants.id = categories.restaurant_id
      WHERE restaurants.owner_user_id = $1
      ORDER BY
        CASE
          WHEN categories.sort_order = 0 THEN 999999
          ELSE categories.sort_order
        END ASC,
        categories.created_at ASC
      `,
      [ownerUserId],
    );

    return result.rows;
  }

  async findById(id: string) {
    const result = await pool.query(
      `
      SELECT
        categories.*,
        (
          SELECT COUNT(*)::int
          FROM products
          WHERE products.category_id = categories.id
        ) AS products_count
      FROM categories
      WHERE categories.id = $1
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
      SELECT
        categories.*,
        (
          SELECT COUNT(*)::int
          FROM products
          WHERE products.category_id = categories.id
        ) AS products_count
      FROM categories
      INNER JOIN restaurants
        ON restaurants.id = categories.restaurant_id
      WHERE categories.id = $1
        AND restaurants.owner_user_id = $2
      `,
      [id, ownerUserId],
    );

    return result.rows[0];
  }

  async findByRestaurantId(restaurantId: string) {
    const result = await pool.query(
      `
      SELECT
        categories.*,
        (
          SELECT COUNT(*)::int
          FROM products
          WHERE products.category_id = categories.id
        ) AS products_count
      FROM categories
      WHERE categories.restaurant_id = $1
      ORDER BY
        CASE
          WHEN categories.sort_order = 0 THEN 999999
          ELSE categories.sort_order
        END ASC,
        categories.created_at ASC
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
      SELECT
        categories.*,
        (
          SELECT COUNT(*)::int
          FROM products
          WHERE products.category_id = categories.id
        ) AS products_count
      FROM categories
      INNER JOIN restaurants
        ON restaurants.id = categories.restaurant_id
      WHERE categories.restaurant_id = $1
        AND restaurants.owner_user_id = $2
      ORDER BY
        CASE
          WHEN categories.sort_order = 0 THEN 999999
          ELSE categories.sort_order
        END ASC,
        categories.created_at ASC
      `,
      [restaurantId, ownerUserId],
    );

    return result.rows;
  }

  private async updateWithReorder(
    client: PoolClient,
    id: string,
    data: UpdateCategoryDTO,
  ) {
    const currentResult = await client.query(
      `
      SELECT *
      FROM categories
      WHERE id = $1
      FOR UPDATE
      `,
      [id],
    );

    const currentCategory = currentResult.rows[0];

    if (!currentCategory) {
      return undefined;
    }

    const oldOrder = Number(currentCategory.sort_order ?? 0);

    let newOrder = oldOrder;

    if (data.sort_order !== undefined) {
      newOrder = data.sort_order;
    }

    if (newOrder !== oldOrder) {
      // De "sem ordem" para uma posição.
      if (oldOrder === 0 && newOrder > 0) {
        await client.query(
          `
          UPDATE categories
          SET
            sort_order = sort_order + 1,
            updated_at = NOW()
          WHERE restaurant_id = $1
            AND id <> $2
            AND sort_order > 0
            AND sort_order >= $3
          `,
          [
            currentCategory.restaurant_id,
            id,
            newOrder,
          ],
        );
      }

      // De uma posição para "sem ordem".
      if (oldOrder > 0 && newOrder === 0) {
        await client.query(
          `
          UPDATE categories
          SET
            sort_order = sort_order - 1,
            updated_at = NOW()
          WHERE restaurant_id = $1
            AND id <> $2
            AND sort_order > $3
          `,
          [
            currentCategory.restaurant_id,
            id,
            oldOrder,
          ],
        );
      }

      // Move para cima.
      // Ex.: posição 3 -> posição 1.
      if (
        oldOrder > 0 &&
        newOrder > 0 &&
        newOrder < oldOrder
      ) {
        await client.query(
          `
          UPDATE categories
          SET
            sort_order = sort_order + 1,
            updated_at = NOW()
          WHERE restaurant_id = $1
            AND id <> $2
            AND sort_order >= $3
            AND sort_order < $4
          `,
          [
            currentCategory.restaurant_id,
            id,
            newOrder,
            oldOrder,
          ],
        );
      }

      // Move para baixo.
      // Ex.: posição 1 -> posição 3.
      if (
        oldOrder > 0 &&
        newOrder > 0 &&
        newOrder > oldOrder
      ) {
        await client.query(
          `
          UPDATE categories
          SET
            sort_order = sort_order - 1,
            updated_at = NOW()
          WHERE restaurant_id = $1
            AND id <> $2
            AND sort_order > $3
            AND sort_order <= $4
          `,
          [
            currentCategory.restaurant_id,
            id,
            oldOrder,
            newOrder,
          ],
        );
      }
    }

    const shouldUpdateEmoji =
      data.emoji !== undefined;

    const shouldUpdateWeekdays =
      data.available_weekdays !== undefined;

    const result = await client.query(
      `
      UPDATE categories
      SET
        name = COALESCE($1, name),
        emoji =
          CASE
            WHEN $2::boolean THEN $3
            ELSE emoji
          END,
        sort_order = $4,
        available_weekdays =
          CASE
            WHEN $5::boolean THEN $6::smallint[]
            ELSE available_weekdays
          END,
        updated_at = NOW()
      WHERE id = $7
      RETURNING *
      `,
      [
        data.name ?? null,
        shouldUpdateEmoji,
        data.emoji ?? null,
        newOrder,
        shouldUpdateWeekdays,
        data.available_weekdays ?? null,
        id,
      ],
    );

    return result.rows[0];
  }

  async update(
    id: string,
    data: UpdateCategoryDTO,
  ) {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const currentResult = await client.query(
        `
        SELECT restaurant_id
        FROM categories
        WHERE id = $1
        `,
        [id],
      );

      const currentCategory = currentResult.rows[0];

      if (!currentCategory) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const restaurantExists = await this.lockRestaurant(
        client,
        currentCategory.restaurant_id,
      );

      if (!restaurantExists) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const category = await this.updateWithReorder(
        client,
        id,
        data,
      );

      await client.query("COMMIT");

      return category;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async updateForOwner(
    id: string,
    ownerUserId: string,
    data: UpdateCategoryDTO,
  ) {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const currentResult = await client.query(
        `
        SELECT categories.restaurant_id
        FROM categories
        INNER JOIN restaurants
          ON restaurants.id = categories.restaurant_id
        WHERE categories.id = $1
          AND restaurants.owner_user_id = $2
        `,
        [id, ownerUserId],
      );

      const currentCategory = currentResult.rows[0];

      if (!currentCategory) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const hasAccess = await this.lockRestaurant(
        client,
        currentCategory.restaurant_id,
        ownerUserId,
      );

      if (!hasAccess) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const category = await this.updateWithReorder(
        client,
        id,
        data,
      );

      await client.query("COMMIT");

      return category;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async activate(id: string) {
    const result = await pool.query(
      `
      UPDATE categories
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
      UPDATE categories
      SET
        is_active = true,
        updated_at = NOW()
      WHERE categories.id = $1
        AND EXISTS (
          SELECT 1
          FROM restaurants
          WHERE restaurants.id = categories.restaurant_id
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
      UPDATE categories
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
      UPDATE categories
      SET
        is_active = false,
        updated_at = NOW()
      WHERE categories.id = $1
        AND EXISTS (
          SELECT 1
          FROM restaurants
          WHERE restaurants.id = categories.restaurant_id
            AND restaurants.owner_user_id = $2
        )
      RETURNING *
      `,
      [id, ownerUserId],
    );

    return result.rows[0];
  }

  private async deleteWithReorder(
    client: PoolClient,
    id: string,
  ) {
    const currentResult = await client.query(
      `
      SELECT *
      FROM categories
      WHERE id = $1
      FOR UPDATE
      `,
      [id],
    );

    const currentCategory = currentResult.rows[0];

    if (!currentCategory) {
      return undefined;
    }

    const oldOrder = Number(currentCategory.sort_order ?? 0);

    const deleteResult = await client.query(
      `
      DELETE FROM categories
      WHERE id = $1
      RETURNING *
      `,
      [id],
    );

    const category = deleteResult.rows[0];

    // Se apagou uma categoria ordenada,
    // fecha o espaço deixado por ela.
    if (category && oldOrder > 0) {
      await client.query(
        `
        UPDATE categories
        SET
          sort_order = sort_order - 1,
          updated_at = NOW()
        WHERE restaurant_id = $1
          AND sort_order > $2
        `,
        [
          currentCategory.restaurant_id,
          oldOrder,
        ],
      );
    }

    return category;
  }

  async delete(id: string) {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const currentResult = await client.query(
        `
        SELECT restaurant_id
        FROM categories
        WHERE id = $1
        `,
        [id],
      );

      const currentCategory = currentResult.rows[0];

      if (!currentCategory) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const restaurantExists = await this.lockRestaurant(
        client,
        currentCategory.restaurant_id,
      );

      if (!restaurantExists) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const category = await this.deleteWithReorder(
        client,
        id,
      );

      await client.query("COMMIT");

      return category;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async deleteForOwner(
    id: string,
    ownerUserId: string,
  ) {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const currentResult = await client.query(
        `
        SELECT categories.restaurant_id
        FROM categories
        INNER JOIN restaurants
          ON restaurants.id = categories.restaurant_id
        WHERE categories.id = $1
          AND restaurants.owner_user_id = $2
        `,
        [id, ownerUserId],
      );

      const currentCategory = currentResult.rows[0];

      if (!currentCategory) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const hasAccess = await this.lockRestaurant(
        client,
        currentCategory.restaurant_id,
        ownerUserId,
      );

      if (!hasAccess) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const category = await this.deleteWithReorder(
        client,
        id,
      );

      await client.query("COMMIT");

      return category;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async findByNameAndRestaurantId(
    restaurantId: string,
    name: string,
  ) {
    const result = await pool.query(
      `
      SELECT *
      FROM categories
      WHERE restaurant_id = $1
        AND LOWER(TRIM(name)) = LOWER(TRIM($2))
      `,
      [restaurantId, name],
    );

    return result.rows[0];
  }

  async findByNameAndRestaurantIdExceptId(
    restaurantId: string,
    name: string,
    categoryId: string,
  ) {
    const result = await pool.query(
      `
      SELECT *
      FROM categories
      WHERE restaurant_id = $1
        AND LOWER(TRIM(name)) = LOWER(TRIM($2))
        AND id <> $3
      `,
      [restaurantId, name, categoryId],
    );

    return result.rows[0];
  }
}