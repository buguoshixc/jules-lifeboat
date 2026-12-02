# Acme Web Portal — Repository Memory

## Architecture

- The customer portal is a TypeScript React application built with Vite and pnpm.
- Components live in `src/components/`; route-level pages live in `src/routes/`.
- Accessibility checks use Playwright and must remain keyboard navigable.
- The portal consumes the public API and must never receive provider secret keys.

## Conventions

- Prefer server-state hooks over duplicated local state.
- Keep design tokens in `src/styles/tokens.css`.
- Run `pnpm lint` and `pnpm test` before creating a pull request.
- Automated patrol changes use a `patrol/*` branch and a Draft PR.
