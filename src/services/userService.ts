import bcrypt from "bcrypt";

import {
  activateUserById,
  createUser,
  deleteUserById,
  disableUserById,
  findUserByEmail,
  findUserById,
  listUsers,
  updateUserById,
} from "../repositories/userRepository.js";

import { generateToken, type UserRole } from "../config/jwt.js";
import { AppError } from "../utils/AppError.js";
import { isValidCpf, normalizeCpf } from "../utils/cpf.js";

type LoginData = {
  email: string;
  password: string;
};

type CreateUserData = {
  name: string;
  email: string;
  cpf: string;
  password: string;
  role: UserRole;
};

type UpdateUserData = {
  name?: string;
  email?: string;
  role?: UserRole;
};

function isBcryptHash(password: string) {
  return /^\$2b\$\d{2}\$[./A-Za-z0-9]{53}$/.test(password);
}

export async function loginUser({ email, password }: LoginData) {
  const user = await findUserByEmail(email);

  if (!user) {
    throw new AppError("E-mail ou senha inválidos", 401);
  }

  if (!user.is_active) {
    throw new AppError("Usuário inativo", 401);
  }

  if (!isBcryptHash(user.password)) {
    console.warn(`Usuário ${user.email} está com senha fora do padrão bcrypt.`);

    throw new AppError("E-mail ou senha inválidos", 401);
  }

  const passwordIsValid = await bcrypt.compare(password, user.password);

  if (!passwordIsValid) {
    throw new AppError("E-mail ou senha inválidos", 401);
  }

  const token = generateToken({
    id: user.id,
    role: user.role as UserRole,
  });

  const { password: _, ...userWithoutPassword } = user;

  return {
    user: userWithoutPassword,
    token,
  };
}

export async function getAllUsers() {
  return listUsers();
}

export async function getUserById(id: string) {
  const user = await findUserById(id);

  if (!user) {
    throw new AppError("Usuário não encontrado", 404);
  }

  return user;
}

export async function createNewUser(data: CreateUserData) {
  if (!isValidCpf(data.cpf ?? "")) throw new AppError("Informe um CPF válido", 400);
  const hashedPassword = await bcrypt.hash(data.password, 10);

  try {
    return await createUser({
      name: data.name,
      email: data.email,
      cpf: normalizeCpf(data.cpf),
      password: hashedPassword,
      role: data.role,
    });
  } catch (error: any) {
    if (error?.code === "23505") {
      throw new AppError(
        error?.constraint === "users_cpf_unique_idx" ? "Este CPF já está cadastrado" : "E-mail ou CPF já cadastrado",
        409,
      );
    }
    throw error;
  }
}

export async function updateUser(id: string, data: UpdateUserData) {
  const userExists = await findUserById(id);

  if (!userExists) {
    throw new AppError("Usuário não encontrado", 404);
  }

  const user = await updateUserById(id, data);

  if (!user) {
    throw new AppError("Usuário não encontrado", 404);
  }

  return user;
}

export async function updateOwnUser(
  id: string,
  data: {
    name?: string;
  },
) {
  const userExists = await findUserById(id);

  if (!userExists) {
    throw new AppError("Usuário não encontrado", 404);
  }

  const name = data.name?.trim();

  if (!name) {
    throw new AppError("Nome é obrigatório", 400);
  }

  if (name.length < 2) {
    throw new AppError("Nome deve ter pelo menos 2 caracteres", 400);
  }

  const user = await updateUserById(id, {
    name,
  });

  if (!user) {
    throw new AppError("Usuário não encontrado", 404);
  }

  return user;
}

export async function activateUser(id: string) {
  const user = await activateUserById(id);

  if (!user) {
    throw new AppError("Usuário não encontrado", 404);
  }

  return user;
}

export async function disableUser(id: string) {
  const user = await disableUserById(id);

  if (!user) {
    throw new AppError("Usuário não encontrado", 404);
  }

  return user;
}

export async function deleteUser(id: string) {
  const user = await deleteUserById(id);

  if (!user) {
    throw new AppError("Usuário não encontrado", 404);
  }

  return user;
}