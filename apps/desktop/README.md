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

The helper (`--apparmor` also writes the launcher entry above) prints the profile and the two commands first, then runs them with `sudo` (it asks for your password): it writes `/etc/apparmor.d/tokama-dev-electron-<8 hex digits>` and loads it with `apparmor_parser -r`. The name comes from the Electron binary's path, so each checkout has its own profile and checkouts do not replace each other's. A profile of your own at that name that differs is first copied to `~/.local/state/tokama/apparmor/` (your own folder, no `sudo`; a copy inside `/etc/apparmor.d` could be loaded at boot as a second profile) with the time in the file name, and the helper says where the copy went. A profile the helper made itself is replaced without a copy. If `apparmor_parser` fails, the new file stays in `/etc/apparmor.d`; the error says how to undo it. Add your own rules in `/etc/apparmor.d/local/<profile name>`.

Two profiles for one binary cancel each other: AppArmor attaches neither, and `pnpm dev` still fails on the sandbox. The helper reads the top-level files of `/etc/apparmor.d` (no `sudo` needed) and reports any other profile attached to this exact binary, such as an older hand-made `tokama-dev-electron`, with the commands that save it to `~/.local/state/tokama/apparmor/`, unload it (`sudo apparmor_parser -R <file>`) and delete it (`sudo rm <file>`). With `--apparmor` it asks `[y/N]` before it does that, and it refuses to go on when there is no terminal to ask on. If that file holds other profiles too, the report and the question name them, because the commands remove the whole file. A file that has a link in `/etc/apparmor.d/disable/` is not loaded and is left out.

Without `--apparmor` the helper never runs `sudo`: on a system with the restriction it prints the profile, the commands and whether a profile for this binary is installed, so you can run the commands yourself; on other systems it prints nothing about AppArmor.

The profile names the Electron binary by its absolute path, so run the helper again after an Electron upgrade or after you move the checkout. The helper lists profiles of its own whose binary is gone, with the command that removes each. `linux:dev-entry --remove` removes only the launcher entry.

The profile relaxes the user-namespace restriction for this one binary, and Electron can run any code its user gives it. Remove the profile when you stop working on Tokama: `sudo apparmor_parser -R /etc/apparmor.d/<profile name> && sudo rm /etc/apparmor.d/<profile name>`.
