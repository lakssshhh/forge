#!/bin/bash

function ping_server() {
    echo "Waiting for server to start..."
    sleep 2  # Give server time to boot before first check

    counter=0
    response=$(curl -s -o /dev/null -w "%{http_code}" "http://localhost:3000")

    while [[ ${response} -ne 200 ]]; do
        sleep 0.5  # Wait on EVERY iteration, not just every 20
        let counter++

        if (( counter % 10 == 0 )); then
            echo "Still waiting... (${counter} attempts)"
        fi

        response=$(curl -s -o /dev/null -w "%{http_code}" "http://localhost:3000")
    done

    echo "Server is up after ${counter} attempts!"
}

ping_server &
cd /home/user && npx next dev --turbopack