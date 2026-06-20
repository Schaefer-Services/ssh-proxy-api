# 🔧 SSH Proxy API

Persistent SSH sessions for LLMs. No more paramiko reinstalls.

## Endpoints

| Method | Path | Description |
|---|---|---|
| POST | /ssh/new | Create SSH session |
| POST | /ssh/:id/exec | Execute command |
| GET | /ssh/:id/output | Poll output |
| GET | /ssh/sessions | List sessions |
| DELETE | /ssh/:id | Close session |

## Auth
Mind Key as Bearer token (verified against Synapse API).

## Docker
```bash
docker build -t ssh-proxy .
docker run -p 12900:12900 ssh-proxy
```
