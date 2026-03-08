import type { FastifyInstance } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import {
  RegisterBody,
  RegisterResponse,
  LoginBody,
  LoginResponse,
  RefreshBody,
  AuthTokenResponse,
  MessageResponse,
  ErrorResponse,
} from './schemas.js';
import { registerHandler } from './register.js';
import { loginHandler } from './login.js';
import { refreshHandler } from './refresh.js';
import { logoutHandler } from './logout.js';

export default async function authRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  // POST /register -- 5 per 15 min per IP
  app.post(
    '/register',
    {
      config: {
        rateLimit: { max: 5, timeWindow: '15 minutes' },
      },
      schema: {
        body: RegisterBody,
        response: { 201: RegisterResponse, 409: ErrorResponse, 400: ErrorResponse },
      },
    },
    registerHandler.bind(fastify)
  );

  // POST /login -- 10 per 10 min per IP
  app.post(
    '/login',
    {
      config: {
        rateLimit: { max: 10, timeWindow: '10 minutes' },
      },
      schema: {
        body: LoginBody,
        response: { 200: LoginResponse, 401: ErrorResponse },
      },
    },
    loginHandler.bind(fastify)
  );

  // POST /refresh -- 20 per min per IP
  app.post(
    '/refresh',
    {
      config: {
        rateLimit: { max: 20, timeWindow: '1 minute' },
      },
      schema: {
        body: RefreshBody,
        response: { 200: AuthTokenResponse, 401: ErrorResponse },
      },
    },
    refreshHandler.bind(fastify)
  );

  // POST /logout -- requires valid access token
  app.post(
    '/logout',
    {
      preHandler: [fastify.authenticate],
      schema: {
        response: { 200: MessageResponse, 401: ErrorResponse },
      },
    },
    logoutHandler.bind(fastify)
  );
}
