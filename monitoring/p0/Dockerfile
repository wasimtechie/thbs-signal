FROM python:3.12.12-slim AS runtime
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --requirement requirements.txt
COPY *.py ./
COPY migrations ./migrations
RUN install -d -o 10001 -g 0 /var/lib/pulse-collector /var/lib/pulse-alerts /var/lib/pulse-effects
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 10001
CMD ["uvicorn", "api:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]

FROM runtime AS aws
ADD --checksum=sha256:8d8dc42958c7b9351846609d552b4b38f3b19c92c9d4816b2f814fd148fe18be --chmod=0444 https://truststore.pki.rds.amazonaws.com/eu-north-1/eu-north-1-bundle.pem /etc/rds.pem

FROM python:3.12.12-slim AS local-dependencies
COPY requirements-local.txt .
RUN pip install --no-cache-dir --only-binary=:all: --target=/packages -r requirements-local.txt

FROM runtime AS local
COPY --from=local-dependencies /packages/ /usr/local/lib/python3.12/site-packages/
