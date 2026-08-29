import { CategoryRepository } from "../repositories/categoryRepository.js";
import { findRestaurantByIdForOwner } from "../repositories/restaurantRepository.js";

import type {
  CreateCategoryDTO,
  UpdateCategoryDTO,
} from "../repositories/categoryRepository.js";

import type { AuthUser } from "../config/jwt.js";

const categoryRepository = new CategoryRepository();

const ALL_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

function validateSortOrder(sortOrder?: number) {
  if (sortOrder === undefined) {
    return;
  }

  if (!Number.isInteger(sortOrder)) {
    throw new Error(
      "A ordem da categoria deve ser um número inteiro",
    );
  }

  if (sortOrder < 0) {
    throw new Error(
      "A ordem da categoria não pode ser negativa",
    );
  }
}

function normalizeAvailableWeekdays(
  weekdays?: number[],
) {
  if (weekdays === undefined) {
    return undefined;
  }

  if (!Array.isArray(weekdays)) {
    throw new Error(
      "Dias disponíveis inválidos",
    );
  }

  if (weekdays.length === 0) {
    throw new Error(
      "Selecione pelo menos um dia da semana",
    );
  }

  const normalized = weekdays.map(
    (day) => Number(day),
  );

  for (const day of normalized) {
    if (
      !Number.isInteger(day) ||
      day < 0 ||
      day > 6
    ) {
      throw new Error(
        "Dia da semana inválido",
      );
    }
  }

  const uniqueDays = [
    ...new Set(normalized),
  ];

  if (
    uniqueDays.length !==
    normalized.length
  ) {
    throw new Error(
      "Os dias da semana não podem se repetir",
    );
  }

  return uniqueDays.sort(
    (a, b) => a - b,
  );
}

export class CategoryService {
  /* =========================================================
     CRIAR
  ========================================================= */

  async create(
    data: CreateCategoryDTO,
    user: AuthUser,
  ) {
    if (!data.restaurant_id) {
      throw new Error(
        "ID do restaurante é obrigatório",
      );
    }

    if (!data.name) {
      throw new Error(
        "Nome da categoria é obrigatório",
      );
    }

    validateSortOrder(
      data.sort_order,
    );

    const availableWeekdays =
      normalizeAvailableWeekdays(
        data.available_weekdays,
      ) ?? ALL_WEEKDAYS;

    const normalizedData: CreateCategoryDTO = {
      ...data,

      name:
        data.name.trim(),

      emoji:
        data.emoji?.trim() || null,

      available_weekdays:
        availableWeekdays,
    };

    /* =========================
       VERIFICAR ACESSO OWNER
    ========================= */

    if (
      user.role !== "MASTER"
    ) {
      const restaurant =
        await findRestaurantByIdForOwner(
          normalizedData.restaurant_id,
          user.id,
        );

      if (!restaurant) {
        throw new Error(
          "Acesso negado ao restaurante",
        );
      }

      if (
        restaurant.status !==
        "ACTIVE"
      ) {
        throw new Error(
          "Restaurante bloqueado",
        );
      }
    }

    /* =========================
       NOME DUPLICADO
    ========================= */

    const categoryExists =
      await categoryRepository.findByNameAndRestaurantId(
        normalizedData.restaurant_id,
        normalizedData.name,
      );

    if (categoryExists) {
      throw new Error(
        "Já existe uma categoria com esse nome neste restaurante",
      );
    }

    /* =========================
       MASTER
    ========================= */

    if (
      user.role === "MASTER"
    ) {
      const category =
        await categoryRepository.create(
          normalizedData,
        );

      if (!category) {
        throw new Error(
          "Restaurante não encontrado",
        );
      }

      return category;
    }

    /* =========================
       OWNER
    ========================= */

    const category =
      await categoryRepository.createForOwner(
        normalizedData,
        user.id,
      );

    if (!category) {
      throw new Error(
        "Acesso negado ao restaurante",
      );
    }

    return category;
  }


  /* =========================================================
     LISTAR TODAS
  ========================================================= */

  async findAll(
    user: AuthUser,
  ) {
    if (
      user.role === "MASTER"
    ) {
      return await categoryRepository.findAll();
    }

    return await categoryRepository.findAllForOwner(
      user.id,
    );
  }


  /* =========================================================
     BUSCAR POR ID
  ========================================================= */

  async findById(
    id: string,
    user: AuthUser,
  ) {
    if (
      user.role === "MASTER"
    ) {
      const category =
        await categoryRepository.findById(
          id,
        );

      if (!category) {
        throw new Error(
          "Categoria não encontrada",
        );
      }

      return category;
    }

    const category =
      await categoryRepository.findByIdForOwner(
        id,
        user.id,
      );

    if (!category) {
      throw new Error(
        "Categoria não encontrada ou acesso negado",
      );
    }

    return category;
  }


  /* =========================================================
     LISTAR POR RESTAURANTE
  ========================================================= */

  async findByRestaurantId(
    restaurantId: string,
    user: AuthUser,
  ) {
    if (!restaurantId) {
      throw new Error(
        "ID do restaurante é obrigatório",
      );
    }

    if (
      user.role === "MASTER"
    ) {
      return await categoryRepository.findByRestaurantId(
        restaurantId,
      );
    }

    const restaurant =
      await findRestaurantByIdForOwner(
        restaurantId,
        user.id,
      );

    if (!restaurant) {
      throw new Error(
        "Acesso negado ao restaurante",
      );
    }

    if (
      restaurant.status !==
      "ACTIVE"
    ) {
      throw new Error(
        "Restaurante bloqueado",
      );
    }

    return await categoryRepository.findByRestaurantIdForOwner(
      restaurantId,
      user.id,
    );
  }


  /* =========================================================
     ATUALIZAR
  ========================================================= */

  async update(
    id: string,
    data: UpdateCategoryDTO,
    user: AuthUser,
  ) {
    validateSortOrder(
      data.sort_order,
    );

    const availableWeekdays =
      normalizeAvailableWeekdays(
        data.available_weekdays,
      );

    const normalizedData: UpdateCategoryDTO = {
      ...data,
    };

    if (
      data.name !== undefined
    ) {
      normalizedData.name =
        data.name.trim();
    }

    if (
      data.emoji !== undefined
    ) {
      normalizedData.emoji =
        data.emoji?.trim() || null;
    }

    if (
      availableWeekdays !==
      undefined
    ) {
      normalizedData.available_weekdays =
        availableWeekdays;
    }

    /* =========================
       MASTER
    ========================= */

    if (
      user.role === "MASTER"
    ) {
      const currentCategory =
        await categoryRepository.findById(
          id,
        );

      if (!currentCategory) {
        throw new Error(
          "Categoria não encontrada",
        );
      }

      if (
        normalizedData.name
      ) {
        const categoryExists =
          await categoryRepository.findByNameAndRestaurantIdExceptId(
            currentCategory.restaurant_id,
            normalizedData.name,
            id,
          );

        if (categoryExists) {
          throw new Error(
            "Já existe uma categoria com esse nome neste restaurante",
          );
        }
      }

      const category =
        await categoryRepository.update(
          id,
          normalizedData,
        );

      if (!category) {
        throw new Error(
          "Categoria não encontrada",
        );
      }

      return category;
    }

    /* =========================
       OWNER
    ========================= */

    const currentCategory =
      await categoryRepository.findByIdForOwner(
        id,
        user.id,
      );

    if (!currentCategory) {
      throw new Error(
        "Categoria não encontrada ou acesso negado",
      );
    }

    const restaurant =
      await findRestaurantByIdForOwner(
        currentCategory.restaurant_id,
        user.id,
      );

    if (!restaurant) {
      throw new Error(
        "Acesso negado ao restaurante",
      );
    }

    if (
      restaurant.status !==
      "ACTIVE"
    ) {
      throw new Error(
        "Restaurante bloqueado",
      );
    }

    if (
      normalizedData.name
    ) {
      const categoryExists =
        await categoryRepository.findByNameAndRestaurantIdExceptId(
          currentCategory.restaurant_id,
          normalizedData.name,
          id,
        );

      if (categoryExists) {
        throw new Error(
          "Já existe uma categoria com esse nome neste restaurante",
        );
      }
    }

    const category =
      await categoryRepository.updateForOwner(
        id,
        user.id,
        normalizedData,
      );

    if (!category) {
      throw new Error(
        "Categoria não encontrada ou acesso negado",
      );
    }

    return category;
  }


  /* =========================================================
     ATIVAR
  ========================================================= */

  async activate(
    id: string,
    user: AuthUser,
  ) {
    if (
      user.role === "MASTER"
    ) {
      const category =
        await categoryRepository.activate(
          id,
        );

      if (!category) {
        throw new Error(
          "Categoria não encontrada",
        );
      }

      return category;
    }

    const currentCategory =
      await categoryRepository.findByIdForOwner(
        id,
        user.id,
      );

    if (!currentCategory) {
      throw new Error(
        "Categoria não encontrada ou acesso negado",
      );
    }

    const restaurant =
      await findRestaurantByIdForOwner(
        currentCategory.restaurant_id,
        user.id,
      );

    if (!restaurant) {
      throw new Error(
        "Acesso negado ao restaurante",
      );
    }

    if (
      restaurant.status !==
      "ACTIVE"
    ) {
      throw new Error(
        "Restaurante bloqueado",
      );
    }

    const category =
      await categoryRepository.activateForOwner(
        id,
        user.id,
      );

    if (!category) {
      throw new Error(
        "Categoria não encontrada ou acesso negado",
      );
    }

    return category;
  }


  /* =========================================================
     DESATIVAR
  ========================================================= */

  async disable(
    id: string,
    user: AuthUser,
  ) {
    if (
      user.role === "MASTER"
    ) {
      const category =
        await categoryRepository.disable(
          id,
        );

      if (!category) {
        throw new Error(
          "Categoria não encontrada",
        );
      }

      return category;
    }

    const currentCategory =
      await categoryRepository.findByIdForOwner(
        id,
        user.id,
      );

    if (!currentCategory) {
      throw new Error(
        "Categoria não encontrada ou acesso negado",
      );
    }

    const restaurant =
      await findRestaurantByIdForOwner(
        currentCategory.restaurant_id,
        user.id,
      );

    if (!restaurant) {
      throw new Error(
        "Acesso negado ao restaurante",
      );
    }

    if (
      restaurant.status !==
      "ACTIVE"
    ) {
      throw new Error(
        "Restaurante bloqueado",
      );
    }

    const category =
      await categoryRepository.disableForOwner(
        id,
        user.id,
      );

    if (!category) {
      throw new Error(
        "Categoria não encontrada ou acesso negado",
      );
    }

    return category;
  }


  /* =========================================================
     DELETAR
  ========================================================= */

  async delete(
    id: string,
    user: AuthUser,
  ) {
    /* =========================
       MASTER
    ========================= */

    if (
      user.role === "MASTER"
    ) {
      const category =
        await categoryRepository.delete(
          id,
        );

      if (!category) {
        throw new Error(
          "Categoria não encontrada",
        );
      }

      return {
        message:
          "Categoria deletada com sucesso",
      };
    }

    /* =========================
       OWNER
    ========================= */

    const currentCategory =
      await categoryRepository.findByIdForOwner(
        id,
        user.id,
      );

    if (!currentCategory) {
      throw new Error(
        "Categoria não encontrada ou acesso negado",
      );
    }

    const restaurant =
      await findRestaurantByIdForOwner(
        currentCategory.restaurant_id,
        user.id,
      );

    if (!restaurant) {
      throw new Error(
        "Acesso negado ao restaurante",
      );
    }

    if (
      restaurant.status !==
      "ACTIVE"
    ) {
      throw new Error(
        "Restaurante bloqueado",
      );
    }

    const category =
      await categoryRepository.deleteForOwner(
        id,
        user.id,
      );

    if (!category) {
      throw new Error(
        "Categoria não encontrada ou acesso negado",
      );
    }

    return {
      message:
        "Categoria deletada com sucesso",
    };
  }
}