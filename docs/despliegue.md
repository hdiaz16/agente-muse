# Guía de despliegue (mini PC / VPS)

El agente corre con Bun, sin dependencias npm. Dos formas de desplegarlo:

## 1. Con Bun instalado

```bash
git clone <repo> agente && cd agente
cp .env.example .env   # rellena solo lo que uses; nada de claves en git
bun run test           # suite completa con mocks, sin API key
bun run server         # interfaz web en http://localhost:3000
bun run src/infra.ts   # supervisor: relanza el servidor si cae
```

## 2. Binario único (sin Bun en destino)

```bash
bun run compile        # genera ./agente (servidor) y ./agente-supervisor
./agente               # interfaz web
./agente-supervisor    # supervisor con reinicio automático
```

Nota honesta: `bun build --compile` empaqueta el runtime; el binario sigue
necesitando la carpeta `home/` (memoria, bóveda, respaldos) y `skills/`
junto a él o vía `AGENT_HOME`.

## systemd

`deploy/agente.service` es el ejemplo: usuario dedicado, variables en
`/etc/agente.env` (permisos 600), `Restart=on-failure` como segunda red
detrás del supervisor propio, y sistema de archivos protegido salvo
`home/`.

## Variables clave

Ver `.env.example`. Mínimo para modelo real: `AGENT_BASE_URL`,
`AGENT_API_KEY`, `AGENT_MODEL`. Bóveda: `AGENT_VAULT_PASSPHRASE`.
Notificaciones: `AGENT_NOTIFY_WEBHOOK` y/o `AGENT_NOTIFY_EMAIL`.

## Respaldos

El fondo crea un respaldo diario de `home/` en `home/backups/` con rotación
de 7. Para salir de la máquina, sincroniza esa carpeta fuera (rsync/restic);
el respaldo local no protege contra pérdida del disco.
