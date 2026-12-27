-- The icon and colour an owner or admin picks for a team, a department or a user group.
-- NULL means nobody picked one: the client draws the automatic icon. `icon` holds an icon name
-- (`rocket`) or one emoji; the service checks which, the database only bounds it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE teams
    ADD COLUMN icon text NULL,
    ADD COLUMN color text NULL,
    ADD CONSTRAINT ck_teams_icon CHECK (char_length(icon) BETWEEN 1 AND 40),
    ADD CONSTRAINT ck_teams_color CHECK (
        color IN ('blue', 'purple', 'teal', 'green', 'yellow', 'orange', 'red', 'pink', 'gray'));

ALTER TABLE departments
    ADD COLUMN icon text NULL,
    ADD COLUMN color text NULL,
    ADD CONSTRAINT ck_departments_icon CHECK (char_length(icon) BETWEEN 1 AND 40),
    ADD CONSTRAINT ck_departments_color CHECK (
        color IN ('blue', 'purple', 'teal', 'green', 'yellow', 'orange', 'red', 'pink', 'gray'));

ALTER TABLE user_groups
    ADD COLUMN icon text NULL,
    ADD COLUMN color text NULL,
    ADD CONSTRAINT ck_user_groups_icon CHECK (char_length(icon) BETWEEN 1 AND 40),
    ADD CONSTRAINT ck_user_groups_color CHECK (
        color IN ('blue', 'purple', 'teal', 'green', 'yellow', 'orange', 'red', 'pink', 'gray'));
