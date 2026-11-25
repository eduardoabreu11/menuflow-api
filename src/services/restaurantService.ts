import type { AuthUser } from "../config/jwt.js";
import { AppError } from "../utils/AppError.js";

import {
  listRestaurants,
  listRestaurantsForOwner,
  findRestaurantById,
  findRestaurantByIdForOwner,
  findRestaurantBySlugForOwner,
  createRestaurant,
  updateRestaurant,
  updateRestaurantForOwner,
  blockRestaurant,
  activateRestaurant,
  deleteRestaurant,
} from "../repositories/restaurantRepository.js";

import type {
  CreateRestaurantData,
  UpdateRestaurantData,
} from "../repositories/restaurantRepository.js";

export async function getAllRestaurants(user: AuthUser) {
  if (user.role === "MASTER") {
    return await listRestaurants();
  }

  return await listRestaurantsForOwner(user.id);
}

export async function getRestaurantById(id: string, user: AuthUser) {
  if (user.role === "MASTER") {
    const restaurant = await findRestaurantById(id);

    if (!restaurant) {
      throw new Error("Restaurante não encontrado");
    }

    return restaurant;
  }

  const restaurant = await findRestaurantByIdForOwner(id, user.id);

  if (!restaurant) {
    throw new Error("Restaurante não encontrado ou acesso negado");
  }

  return restaurant;
}

export async function createNewRestaurant(
  data: CreateRestaurantData,
  user: AuthUser,
) {
  if (!data.name) {
    throw new Error("Nome do restaurante é obrigatório");
  }

  if (!data.slug) {
    throw new Error("Slug do restaurante é obrigatório");
  }

  const ownerId = user.role === "MASTER" ? data.owner_user_id : user.id;
  if (!ownerId) throw new Error("ID do proprietário obrigatório");
  const slugExists = await findRestaurantBySlugForOwner(data.slug, ownerId);

  if (slugExists) {
    throw new Error("Slug já cadastrado");
  }

  if (user.role === "MASTER") {
    if (!data.owner_user_id) {
      throw new Error("ID do dono do restaurante é obrigatório");
    }

    return await createRestaurant(data);
  }

  return await createRestaurant({
    ...data,
    owner_user_id: user.id,
  });
}

export async function updateRestaurantById(
  id: string,
  data: UpdateRestaurantData,
  user: AuthUser,
) {
  if (!data.name) {
    throw new Error("Nome do restaurante é obrigatório");
  }

  if (!data.slug) {
    throw new Error("Slug do restaurante é obrigatório");
  }

  if (user.role === "MASTER") {
    const existing = await findRestaurantById(id);
    if (!existing) throw new Error("Restaurante não encontrado");
    const ownerId = existing.owner_user_id;
    const slugExists = await findRestaurantBySlugForOwner(data.slug, ownerId);

    if (slugExists && slugExists.id !== id) {
      throw new Error("Slug já cadastrado");
    }

    const restaurant = await updateRestaurant(id, data);

    if (!restaurant) {
      throw new Error("Restaurante não encontrado");
    }

    return restaurant;
  }

  const currentRestaurant = await findRestaurantByIdForOwner(id, user.id);

  if (!currentRestaurant) {
    throw new Error("Restaurante não encontrado ou acesso negado");
  }

  if (currentRestaurant.status !== "ACTIVE") {
    throw new Error("Restaurante bloqueado");
  }

  const slugExists = await findRestaurantBySlugForOwner(data.slug, user.id);

  if (slugExists && slugExists.id !== id) {
    throw new Error("Slug já cadastrado");
  }

  const restaurant = await updateRestaurantForOwner(id, user.id, data);

  if (!restaurant) {
    throw new Error("Restaurante não encontrado ou acesso negado");
  }

  return restaurant;
}

export async function blockRestaurantById(id: string) {
  const restaurant = await findRestaurantById(id);

  if (!restaurant) {
    throw new Error("Restaurante não encontrado");
  }

  return await blockRestaurant(id);
}

export async function activateRestaurantById(id: string) {
  const restaurant = await findRestaurantById(id);

  if (!restaurant) {
    throw new Error("Restaurante não encontrado");
  }

  return await activateRestaurant(id);
}

export async function deleteRestaurantById(id: string, user: AuthUser) {
  const restaurant = await findRestaurantById(id);
  if (!restaurant) throw new AppError("Restaurante não encontrado", 404);
  if (user.role !== "MASTER" && restaurant.owner_user_id !== user.id) {
    throw new AppError("Acesso negado: restaurante de outro proprietário", 403);
  }
  return await deleteRestaurant(id);
}