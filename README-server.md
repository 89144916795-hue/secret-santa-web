# Secret Santa server starter

This is the first deployment step for the Secret Santa web app.

## Environment variables (set in Render, never commit them)
- `SUPABASE_URL`: the Supabase project URL
- `SUPABASE_SERVICE_ROLE_KEY`: the server-only service role key
- `FRONTEND_ORIGIN`: `https://89144916795-hue.github.io`

The server uses the service-role key only on Render. Never put it in `index.html`,
GitHub Pages, or any public repository file.

The `/health` endpoint checks that the service is running.
The temporary `/api/db-check` endpoint checks that the server can reach Supabase.
