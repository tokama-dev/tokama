# Tokama desktop

The Electron app: `src/main` (main process), `src/preload`, `src/renderer` (screens and the brand assets in `src/renderer/brand`), `scripts` (icons, packaging, package checks).

## The app icon on Linux

The desktop shows the icon of the launcher entry (`.desktop` file) that matches the window. Electron sets the window's Wayland `app_id` and X11 `WM_CLASS` to its desktop name without `.desktop`:

- Installed `.deb` or `.rpm`: `desktopName` in `package.json` is `tokama.desktop`, the same as the installed `/usr/share/applications/tokama.desktop`, whose `StartupWMClass` is `tokama` and whose `Icon` is the `tokama` icon in the hicolor sizes 16 to 512.
- `pnpm dev`: there is no installed entry, so the window is named `tokama-dev.desktop`. On X11 the window icon (`build/icons/512x512.png`, made from the brand art by `pnpm --filter @tokama/desktop icons`) is enough. GNOME on Wayland ignores the window icon and shows the generic gear unless an entry named `tokama-dev.desktop` exists. Install one once (it does not start the app and is hidden from the app grid), then start `pnpm dev` again:

The entry only gives the window its icon: "New Window" and "Pin" on it do nothing (its `Exec` is `true`), and the helper refuses to write through a symbolic link at the entry's path.

```sh
pnpm --filter @tokama/desktop linux:dev-entry            # writes ~/.local/share/applications/tokama-dev.desktop
pnpm --filter @tokama/desktop linux:dev-entry --remove   # removes it
```

## `pnpm dev` on Ubuntu 24.04 and later

Ubuntu 24.04 and later set `kernel.apparmor_restrict_unprivileged_userns=1`, which stops an unconfined program from creating a user namespace. Electron's Chromium sandbox needs one, so `pnpm dev` exits at start and the kernel log shows `apparmor="DENIED" operation="capable" profile="unprivileged_userns"`. The installed `.deb` is not affected: it ships its own AppArmor profile. Do not start the dev app with `--no-sandbox`.

Do this once per checkout, with one `sudo` step. It installs an AppArmor profile that lets this checkout's own Electron binary use user namespaces and leaves the sandbox on:

```sh
pnpm --filter @tokama/desktop linux:dev-entry --apparmor
```

The helper prints the profile and the two commands first, then runs them with `sudo` (it asks for your password): it writes `/etc/apparmor.d/tokama-dev-electron` and loads it with `apparmor_parser -r`. An existing profile of that name that differs is first copied to `~/.local/state/tokama/apparmor/tokama-dev-electron.bak-<date>` (your own folder, no `sudo`; a copy inside `/etc/apparmor.d` could be loaded at boot as a second profile of the same name) and then replaced; the helper says where the copy went. Without `--apparmor` the helper never runs `sudo`: it only prints the profile, the commands and whether the installed profile fits, so you can run the commands yourself.

The profile names the Electron binary by its absolute path, so run the helper again after an Electron upgrade or after you move the checkout. The helper tells you when the installed profile is for another binary. `linux:dev-entry --remove` removes only the launcher entry; to remove the profile run `sudo apparmor_parser -R /etc/apparmor.d/tokama-dev-electron && sudo rm /etc/apparmor.d/tokama-dev-electron`.
