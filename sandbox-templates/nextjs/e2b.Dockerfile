FROM node:21-slim

# Install curl
RUN apt-get update && apt-get install -y curl \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Create user home directory
RUN useradd -m -s /bin/bash user

# Copy and set up compile script
COPY compile_page.sh /compile_page.sh
RUN chmod +x /compile_page.sh

# Install dependencies and customize sandbox
WORKDIR /home/user/nextjs-app

RUN npx --yes create-next-app@15.3.4 . --yes

RUN npx --yes shadcn@4.11.0 init --yes -b neutral --force \
    && npx --yes shadcn@4.11.0 add --all --yes

# Move app to home directory
RUN mv /home/user/nextjs-app/* /home/user/ \
    && rm -rf /home/user/nextjs-app

# Copy the use-client enforcement script to project root
COPY ensure-use-client.cjs /home/user/ensure-use-client.cjs

RUN chown -R user:user /home/user

USER user
WORKDIR /home/user