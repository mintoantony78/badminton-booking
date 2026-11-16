-- Runs once, when the MySQL container's volume is first created (see
-- docker-compose.yml). A separate database for `npm run test:integration`,
-- which empties its tables on every run and so must never point at real data.
CREATE DATABASE IF NOT EXISTS badminton_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON badminton_test.* TO 'badminton'@'%';
