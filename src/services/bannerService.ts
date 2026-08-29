import { BannerRepository } from "../repositories/bannerRepository.js";
import { findRestaurantByIdForOwner } from "../repositories/restaurantRepository.js";

import type {
  CreateBannerDTO,
  UpdateBannerDTO,
} from "../repositories/bannerRepository.js";

import type { AuthUser } from "../config/jwt.js";

const bannerRepository = new BannerRepository();

const ALL_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

function normalizeAvailableWeekdays(weekdays?: number[]) {
  if (weekdays === undefined) {
    return undefined;
  }

  if (!Array.isArray(weekdays) || weekdays.length === 0) {
    throw new Error("Selecione pelo menos um dia da semana");
  }

  const normalized = weekdays.map(Number);

  for (const day of normalized) {
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      throw new Error("Dia da semana inválido");
    }
  }

  const unique = [...new Set(normalized)];

  if (unique.length !== normalized.length) {
    throw new Error("Os dias da semana não podem se repetir");
  }

  return unique.sort((a, b) => a - b);
}

export class BannerService {
  async create(data: CreateBannerDTO, user: AuthUser) {
    if (!data.restaurant_id) {
      throw new Error("ID do restaurante é obrigatório");
    }

    if (!data.image_url) {
      throw new Error("URL da imagem desktop é obrigatória");
    }

    const mobileImageUrl =
      data.mobile_image_url?.trim() || null;

    if (data.mobile_is_active === true && !mobileImageUrl) {
      throw new Error(
        "Não é possível ativar o banner mobile sem uma imagem mobile",
      );
    }

    const normalizedData: CreateBannerDTO = {
      ...data,
      image_url: data.image_url.trim(),
      mobile_image_url: mobileImageUrl,
      available_weekdays:
        normalizeAvailableWeekdays(data.available_weekdays) ??
        ALL_WEEKDAYS,
      desktop_is_active:
        data.desktop_is_active ?? true,
      mobile_is_active:
        data.mobile_is_active ??
        Boolean(mobileImageUrl),
    };

    if (user.role !== "MASTER") {
      const restaurant = await findRestaurantByIdForOwner(
        normalizedData.restaurant_id,
        user.id,
      );

      if (!restaurant) {
        throw new Error("Acesso negado ao restaurante");
      }

      if (restaurant.status !== "ACTIVE") {
        throw new Error("Restaurante bloqueado");
      }
    }

    const bannerExists =
      await bannerRepository.findByImageUrlAndRestaurantId(
        normalizedData.restaurant_id,
        normalizedData.image_url,
      );

    if (bannerExists) {
      throw new Error(
        "Já existe um banner com essa imagem neste restaurante",
      );
    }

    if (user.role === "MASTER") {
      return await bannerRepository.create(normalizedData);
    }

    const banner = await bannerRepository.createForOwner(
      normalizedData,
      user.id,
    );

    if (!banner) {
      throw new Error("Acesso negado ao restaurante");
    }

    return banner;
  }

  async findAll(user: AuthUser) {
    if (user.role === "MASTER") {
      return await bannerRepository.findAll();
    }

    return await bannerRepository.findAllForOwner(user.id);
  }

  async findById(id: string, user: AuthUser) {
    if (user.role === "MASTER") {
      const banner = await bannerRepository.findById(id);

      if (!banner) {
        throw new Error("Banner não encontrado");
      }

      return banner;
    }

    const banner = await bannerRepository.findByIdForOwner(
      id,
      user.id,
    );

    if (!banner) {
      throw new Error("Banner não encontrado ou acesso negado");
    }

    const restaurant = await findRestaurantByIdForOwner(
      banner.restaurant_id,
      user.id,
    );

    if (!restaurant) {
      throw new Error("Acesso negado ao restaurante");
    }

    if (restaurant.status !== "ACTIVE") {
      throw new Error("Restaurante bloqueado");
    }

    return banner;
  }

  async findByRestaurantId(
    restaurantId: string,
    user: AuthUser,
  ) {
    if (!restaurantId) {
      throw new Error("ID do restaurante é obrigatório");
    }

    if (user.role === "MASTER") {
      return await bannerRepository.findByRestaurantId(
        restaurantId,
      );
    }

    const restaurant = await findRestaurantByIdForOwner(
      restaurantId,
      user.id,
    );

    if (!restaurant) {
      throw new Error("Acesso negado ao restaurante");
    }

    if (restaurant.status !== "ACTIVE") {
      throw new Error("Restaurante bloqueado");
    }

    return await bannerRepository.findByRestaurantIdForOwner(
      restaurantId,
      user.id,
    );
  }

  async update(
    id: string,
    data: UpdateBannerDTO,
    user: AuthUser,
  ) {
    if (
      data.image_url !== undefined &&
      !data.image_url.trim()
    ) {
      throw new Error("URL da imagem desktop é obrigatória");
    }

    const currentBanner =
      user.role === "MASTER"
        ? await bannerRepository.findById(id)
        : await bannerRepository.findByIdForOwner(
            id,
            user.id,
          );

    if (!currentBanner) {
      throw new Error(
        user.role === "MASTER"
          ? "Banner não encontrado"
          : "Banner não encontrado ou acesso negado",
      );
    }

    if (user.role !== "MASTER") {
      const restaurant =
        await findRestaurantByIdForOwner(
          currentBanner.restaurant_id,
          user.id,
        );

      if (!restaurant) {
        throw new Error("Acesso negado ao restaurante");
      }

      if (restaurant.status !== "ACTIVE") {
        throw new Error("Restaurante bloqueado");
      }
    }

    const normalizedData: UpdateBannerDTO = {
      ...data,
    };

    if (data.image_url !== undefined) {
      normalizedData.image_url =
        data.image_url.trim();
    }

    if (data.mobile_image_url !== undefined) {
      normalizedData.mobile_image_url =
        data.mobile_image_url?.trim() || null;

      if (normalizedData.mobile_image_url === null) {
        normalizedData.mobile_is_active = false;
      }
    }

    if (data.available_weekdays !== undefined) {
      const normalizedWeekdays =
        normalizeAvailableWeekdays(
          data.available_weekdays,
        );

      if (normalizedWeekdays !== undefined) {
        normalizedData.available_weekdays =
          normalizedWeekdays;
      }
    }

    const resultingMobileImage =
      normalizedData.mobile_image_url !== undefined
        ? normalizedData.mobile_image_url
        : currentBanner.mobile_image_url;

    const resultingMobileStatus =
      normalizedData.mobile_is_active !== undefined
        ? normalizedData.mobile_is_active
        : currentBanner.mobile_is_active;

    if (resultingMobileStatus && !resultingMobileImage) {
      throw new Error(
        "Não é possível ativar o banner mobile sem uma imagem mobile",
      );
    }

    if (normalizedData.image_url) {
      const bannerExists =
        await bannerRepository.findByImageUrlAndRestaurantIdExceptId(
          currentBanner.restaurant_id,
          normalizedData.image_url,
          id,
        );

      if (bannerExists) {
        throw new Error(
          "Já existe um banner com essa imagem neste restaurante",
        );
      }
    }

    if (user.role === "MASTER") {
      const banner =
        await bannerRepository.update(
          id,
          normalizedData,
        );

      if (!banner) {
        throw new Error("Banner não encontrado");
      }

      return banner;
    }

    const banner =
      await bannerRepository.updateForOwner(
        id,
        user.id,
        normalizedData,
      );

    if (!banner) {
      throw new Error(
        "Banner não encontrado ou acesso negado",
      );
    }

    return banner;
  }

  /*
   * Métodos antigos de status geral.
   * Mantidos temporariamente para não quebrar
   * as rotas /activate e /disable já existentes.
   *
   * O novo frontend deve usar PATCH /banners/:id
   * com desktop_is_active ou mobile_is_active.
   */

  async activate(id: string, user: AuthUser) {
    if (user.role === "MASTER") {
      const banner = await bannerRepository.activate(id);

      if (!banner) {
        throw new Error("Banner não encontrado");
      }

      return banner;
    }

    const currentBanner =
      await bannerRepository.findByIdForOwner(
        id,
        user.id,
      );

    if (!currentBanner) {
      throw new Error(
        "Banner não encontrado ou acesso negado",
      );
    }

    const restaurant =
      await findRestaurantByIdForOwner(
        currentBanner.restaurant_id,
        user.id,
      );

    if (!restaurant) {
      throw new Error("Acesso negado ao restaurante");
    }

    if (restaurant.status !== "ACTIVE") {
      throw new Error("Restaurante bloqueado");
    }

    const banner =
      await bannerRepository.activateForOwner(
        id,
        user.id,
      );

    if (!banner) {
      throw new Error(
        "Banner não encontrado ou acesso negado",
      );
    }

    return banner;
  }

  async disable(id: string, user: AuthUser) {
    if (user.role === "MASTER") {
      const banner = await bannerRepository.disable(id);

      if (!banner) {
        throw new Error("Banner não encontrado");
      }

      return banner;
    }

    const currentBanner =
      await bannerRepository.findByIdForOwner(
        id,
        user.id,
      );

    if (!currentBanner) {
      throw new Error(
        "Banner não encontrado ou acesso negado",
      );
    }

    const restaurant =
      await findRestaurantByIdForOwner(
        currentBanner.restaurant_id,
        user.id,
      );

    if (!restaurant) {
      throw new Error("Acesso negado ao restaurante");
    }

    if (restaurant.status !== "ACTIVE") {
      throw new Error("Restaurante bloqueado");
    }

    const banner =
      await bannerRepository.disableForOwner(
        id,
        user.id,
      );

    if (!banner) {
      throw new Error(
        "Banner não encontrado ou acesso negado",
      );
    }

    return banner;
  }

  async delete(id: string, user: AuthUser) {
    if (user.role === "MASTER") {
      const banner =
        await bannerRepository.delete(id);

      if (!banner) {
        throw new Error("Banner não encontrado");
      }

      return {
        message: "Banner deletado com sucesso",
      };
    }

    const currentBanner =
      await bannerRepository.findByIdForOwner(
        id,
        user.id,
      );

    if (!currentBanner) {
      throw new Error(
        "Banner não encontrado ou acesso negado",
      );
    }

    const restaurant =
      await findRestaurantByIdForOwner(
        currentBanner.restaurant_id,
        user.id,
      );

    if (!restaurant) {
      throw new Error("Acesso negado ao restaurante");
    }

    if (restaurant.status !== "ACTIVE") {
      throw new Error("Restaurante bloqueado");
    }

    const banner =
      await bannerRepository.deleteForOwner(
        id,
        user.id,
      );

    if (!banner) {
      throw new Error(
        "Banner não encontrado ou acesso negado",
      );
    }

    return {
      message: "Banner deletado com sucesso",
    };
  }
}