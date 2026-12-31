create table products (id serial primary key, name text not null, price_cents int not null);
create table accounts (
  id uuid primary key default gen_random_uuid(), email text not null unique, name text not null,
  phone text, password_hash text not null, created_at timestamptz not null default now()
);
create table sessions (
  token_hash text primary key, account_id uuid not null references accounts,
  expires_at timestamptz not null default now() + interval '1 day'
);
create table carts (id serial primary key, account_id uuid references accounts, created_at timestamptz not null default now());
create table cart_items (
  cart_id int not null references carts, product_id int not null references products,
  quantity int not null check (quantity > 0), primary key (cart_id, product_id)
);
create table orders (
  id serial primary key, cart_id int not null references carts, account_id uuid references accounts,
  reference uuid not null, total_cents int not null,
  discount_code text, cancelled_at timestamptz, created_at timestamptz not null default now()
);
insert into products(name, price_cents) values
  ('Notebook', 1000), ('Desk lamp', 2000), ('Pen', 199), ('Mug', 1295),
  ('Backpack', 4999), ('Sticker', 75), ('Cable', 1149), ('Poster', 1805);
create table payments (
  id serial primary key, order_id int not null references orders, charge_id text not null, amount_cents int not null
);
create table order_items (
  order_id int not null references orders, product_id int not null references products,
  quantity int not null, price_cents int not null, primary key (order_id, product_id)
);
create table refunds (id serial primary key, order_id int not null references orders, amount_cents int not null);
create table receipts (id serial primary key, order_id int not null references orders, sent_at timestamptz not null default now());
