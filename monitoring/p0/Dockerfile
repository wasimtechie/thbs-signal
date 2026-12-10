FROM python:3.12.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --requirement requirements.txt
COPY *.py ./
COPY migrations ./migrations
RUN install -d -o 10001 -g 0 /var/lib/pulse-collector /var/lib/pulse-alerts /var/lib/pulse-effects
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 10001
CMD ["uvicorn", "api:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
