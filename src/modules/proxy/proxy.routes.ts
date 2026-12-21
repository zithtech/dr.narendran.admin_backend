import { Router } from 'express';

import { requireMediaAuth } from '@/http/middleware/authenticate.js';

import { proxyImage } from './proxy.controller.js';

export const proxyRouter = Router();

// Authenticated image & storage proxy route
proxyRouter.get('/image', requireMediaAuth, proxyImage);
