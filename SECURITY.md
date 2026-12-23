# Security

## Supported use

This project is intended for a single person or a small set of mutually trusted Discord users.

It is not a multi-tenant sandbox. OMO runs with the permissions of the operating-system account that starts the bridge.

## Trust assumptions

The deployment assumes:

- the Discord bot token is secret;
- allowed Discord user IDs are controlled by trusted people;
- the Discord server and allowed channels are private;
- the host account and its dependencies are trusted;
- the configured OMO provider is trusted with the task content sent to it.

## Host access

Different ordinary Unix accounts cannot read files inside a mode-700 home directory unless additional permissions grant access.

Root and processes running as the same Unix account can read or modify:

- Discord credentials;
- OMO credentials and sessions;
- bridge configuration;
- repository files;
- process memory and logs.

Do not share the bridge's Unix account. A private VPS or personally controlled machine is required when the host administrator is not trusted.

## Discord credentials

Prefer a token file rather than an inline environment value.

```bash
chmod 600 ~/.config/omo-discord-bridge/discord-token
```

On Linux the bridge also requires the token file to be owned by the service account.

Reset the token immediately if it is exposed. Removing it from a message or Git history does not revoke it.

## Process metadata

The bridge passes task prompts to OMO through stdin. It does not place task text in OMO command-line arguments.

Other users may still see process names, process owners, CPU/GPU use, and other host metadata depending on the operating system configuration.

The OMO child receives a small environment allowlist. Discord credentials are not forwarded. Environment-based model credentials must be explicitly listed in `OMO_ENV_ALLOWLIST`.

The default OMO permission preset is `workspace`. OMO's permission presets are confirmation policies, not OS isolation. `full-access` must be selected explicitly.

`OMO_PERMISSION_RULES` can grant individual tools without changing the whole preset. For example, `eval=allow` permits unattended eval calls while other `workspace` rules remain in force.

## External writes

`REQUIRE_EXTERNAL_WRITE_APPROVAL=true` adds an instruction that requires confirmation before push, merge, publish, deploy, send, purchase, or similar external actions.

This instruction is not a kernel-enforced sandbox. Restrict credentials and repository permissions according to the impact an OMO process is allowed to have.

The timeout kills the detached process group on POSIX and uses `taskkill /T` on Windows. Review this behavior on each target OS before relying on it for hostile workloads.

## Reporting a vulnerability

Open a private GitHub security advisory for the repository. Do not include live bot tokens, OAuth codes, API keys, or private task content.
