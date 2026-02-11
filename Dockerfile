# Use Node.js as the base image
FROM node:18-bullseye

# Install Python and Java (OpenJDK)
RUN apt-get update && apt-get install -y \
    python3 \
    openjdk-11-jdk-headless \
    && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm install

# Copy app source
COPY . .

# Expose port
EXPOSE 3000

# Start command
CMD ["npm", "start"]
