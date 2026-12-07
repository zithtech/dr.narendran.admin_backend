import { Router } from 'express';

import { requireAuth } from '@/http/middleware/authenticate.js';

import { proxyImage } from './proxy.controller.js';

export const proxyRouter = Router();

// Authenticated image & storage proxy route
proxyRouter.get('/image', requireAuth, proxyImage);
