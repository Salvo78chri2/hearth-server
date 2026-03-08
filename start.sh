#!/bin/sh
# Run migrations then start the server
echo "Running database migrations..."
node dist/db/migrate.js
echo "Starting server..."
node dist/server.js
