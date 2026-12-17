# ClearYield on a Linux server. Built and run by hosting/compose.yaml (see hosting/HOSTING.md).
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

# The versions every test last passed with, as run.bat installs them
COPY requirements.lock requirements.txt ./
RUN pip install -r requirements.txt -c requirements.lock

COPY backend ./backend
COPY frontend ./frontend

# Runs as an ordinary user; the database and its backups live in the data volume (/app/data)
RUN useradd --uid 1000 --create-home clearyield && mkdir -p /app/data && chown clearyield /app/data
USER clearyield

EXPOSE 8001
# Only the proxy on the same Docker network reaches this port, so its X-Forwarded headers are trusted
CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8001", "--proxy-headers", "--forwarded-allow-ips", "*"]

HEALTHCHECK --interval=30s --timeout=15s --start-period=30s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://localhost:8001/login', timeout=14).status == 200 else 1)"
