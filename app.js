'use strict';

const express = require('express');
const path = require('path');
const logger = require('morgan');

const config = require('./src/config');
const { authenticate } = require('./src/auth');
const { HttpError } = require('./src/util');

const app = express();
app.disable('x-powered-by');

if (config.logRequests) app.use(logger('dev'));
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Every /v1 route reads the caller's API key (if any); each router then checks the role it needs.
app.use('/v1', authenticate);
app.use('/v1/health', require('./src/routes/health'));
app.use('/v1/packs', require('./src/routes/packs'));
app.use('/v1/instances', require('./src/routes/instances'));
app.use('/v1/submissions', require('./src/routes/submissions'));
app.use('/v1/review', require('./src/routes/review'));
app.use('/v1/concepts', require('./src/routes/concepts'));
app.use('/v1/admin', require('./src/routes/admin'));

app.use('/v1', (req, res, next) => next(new HttpError(404, 'Not found')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500 && !(err instanceof HttpError)) console.error(err);
  res.status(status).json({
    error: status >= 500 && !(err instanceof HttpError) ? 'Internal server error' : err.message,
    ...(err.detail ? { detail: err.detail } : {}),
  });
});

module.exports = app;
