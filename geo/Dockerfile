FROM python:3.13-slim
ENV OSMIUM_POOL_THREADS=2 OPENBLAS_NUM_THREADS=1 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /geo
COPY requirements.txt .
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt && mkdir /cache && chown 65534:65534 /cache
COPY . .
USER 65534:65534
ENTRYPOINT ["python","update.py"]
