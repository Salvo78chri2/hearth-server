import { Type, type Static } from '@sinclair/typebox';

// Request bodies
export const RegisterBody = Type.Object({
  email: Type.String({ format: 'email' }),
  password: Type.String({ minLength: 8, maxLength: 128 }),
});
export type RegisterBodyType = Static<typeof RegisterBody>;

export const LoginBody = Type.Object({
  email: Type.String({ format: 'email' }),
  password: Type.String({ minLength: 1 }),
});
export type LoginBodyType = Static<typeof LoginBody>;

export const RefreshBody = Type.Object({
  refreshToken: Type.String({ minLength: 1 }),
});
export type RefreshBodyType = Static<typeof RefreshBody>;

// Response schemas
export const AuthTokenResponse = Type.Object({
  accessToken: Type.String(),
  refreshToken: Type.String(),
});

export const AccessTokenResponse = Type.Object({
  accessToken: Type.String(),
});

export const MessageResponse = Type.Object({
  message: Type.String(),
});

export const ErrorResponse = Type.Object({
  error: Type.String(),
});

export const UserResponse = Type.Object({
  id: Type.String(),
  email: Type.String(),
  displayName: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String(),
});

export const RegisterResponse = Type.Object({
  user: UserResponse,
  accessToken: Type.String(),
  refreshToken: Type.String(),
});

export const LoginResponse = Type.Object({
  user: UserResponse,
  accessToken: Type.String(),
  refreshToken: Type.String(),
});
