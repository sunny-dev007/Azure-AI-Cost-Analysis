#!/bin/bash

echo "Starting Azure AI Assistant..."
echo "Current directory: $(pwd)"
echo "Listing files:"
ls -la

# Install dependencies if node_modules doesn't exist
if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  npm install --omit=dev
fi

# Start the application
echo "Starting Node.js application..."
node server.js
