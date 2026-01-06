from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
import socket

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates


BASE_DIR = Path(__file__).resolve().parent
SHARED_DIR = BASE_DIR / "shared"

STATIC_DIR = BASE_DIR / "static"
STATIC_JS_PATH = STATIC_DIR / "js" / "app.js"
STATIC_CSS_PATH = STATIC_DIR / "css" / "styles.css"

UPLOAD_CHUNK_SIZE = 1024 * 1024
SSE_EVENT_TIMEOUT_SECONDS = 25
SSE_QUEUE_MAXSIZE = 10


def get_shared_file_path(filename: str) -> tuple[str, Path]:
	safe_name = sanitize_filename(filename)
	shared_root = SHARED_DIR.resolve()
	path = (SHARED_DIR / safe_name).resolve()
	if shared_root not in path.parents and path != shared_root:
		raise HTTPException(status_code=400, detail="Caminho inválido")
	return safe_name, path


def sanitize_filename(raw_name: str) -> str:
	cleaned = Path(raw_name).name.strip()
	cleaned = cleaned.replace("\x00", "")
	if not cleaned:
		raise HTTPException(status_code=400, detail="Nome de arquivo inválido")
	if cleaned in {".", ".."}:
		raise HTTPException(status_code=400, detail="Nome de arquivo inválido")
	if len(cleaned) > 255:
		raise HTTPException(status_code=400, detail="Nome de arquivo muito longo")
	return cleaned


def unique_destination(name: str) -> Path:
	candidate = SHARED_DIR / name
	if not candidate.exists():
		return candidate

	original = Path(name)
	stem = original.stem
	suffix = original.suffix
	counter = 1
	while True:
		new_name = f"{stem} ({counter}){suffix}"
		candidate = SHARED_DIR / new_name
		if not candidate.exists():
			return candidate
		counter += 1


def file_metadata(path: Path) -> dict:
	stat = path.stat()
	modified = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
	return {
		"name": path.name,
		"size_bytes": stat.st_size,
		"modified_utc": modified,
	}


def static_version_token(paths: list[Path]) -> str:
	versions: list[int] = []
	for p in paths:
		try:
			versions.append(p.stat().st_mtime_ns)
		except OSError:
			pass
	return str(max(versions) if versions else datetime.now(timezone.utc).timestamp())


def get_local_ipv4s() -> list[str]:
	ips: set[str] = set()

	def add_ip(value: object) -> None:
		if not isinstance(value, str):
			return
		ip_str = value.strip()
		if not ip_str:
			return
		if ip_str.startswith("127.") or ip_str == "0.0.0.0":
			return
		ips.add(ip_str)

	try:
		with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
			s.connect(("8.8.8.8", 80))
			add_ip(s.getsockname()[0])
	except OSError:
		pass

	try:
		for item in socket.getaddrinfo(socket.gethostname(), None, family=socket.AF_INET):
			add_ip(item[4][0])
	except OSError:
		pass

	return sorted(ips)


def build_suggested_urls(hostname: str, ips: list[str], port: int) -> list[str]:
	candidates: list[str] = [
		f"http://{hostname}:{port}",
	]
	for ip in ips:
		candidates.append(f"http://{ip}:{port}")

	seen: set[str] = set()
	urls: list[str] = []
	for url in candidates:
		if url in seen:
			continue
		seen.add(url)
		urls.append(url)
	return urls


class EventHub:
	def __init__(self) -> None:
		self._subscribers: set[asyncio.Queue[str]] = set()
		self._lock = asyncio.Lock()

	async def subscribe(self) -> asyncio.Queue[str]:
		queue: asyncio.Queue[str] = asyncio.Queue(maxsize=SSE_QUEUE_MAXSIZE)
		async with self._lock:
			self._subscribers.add(queue)
		return queue

	async def unsubscribe(self, queue: asyncio.Queue[str]) -> None:
		async with self._lock:
			self._subscribers.discard(queue)

	async def publish(self, event: str) -> None:
		async with self._lock:
			subscribers = list(self._subscribers)
		for queue in subscribers:
			try:
				queue.put_nowait(event)
			except asyncio.QueueFull:
				pass


@asynccontextmanager
async def lifespan(app: FastAPI):
	SHARED_DIR.mkdir(parents=True, exist_ok=True)
	yield


app = FastAPI(title="LAN Share", lifespan=lifespan)
templates = Jinja2Templates(directory=str(BASE_DIR / "templates"))

event_hub = EventHub()

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/", response_class=HTMLResponse)
def index(request: Request):
	static_version = static_version_token([STATIC_JS_PATH, STATIC_CSS_PATH])
	return templates.TemplateResponse("index.html", {"request": request, "static_version": static_version})


@app.get("/api/server-info", response_class=JSONResponse)
def server_info(request: Request):
	hostname = socket.gethostname()
	ips = get_local_ipv4s()
	port = request.url.port or 80
	base_url = str(request.base_url).rstrip("/")

	urls = build_suggested_urls(hostname, ips, port)

	return {
		"base_url": base_url,
		"hostname": hostname,
		"ips": ips,
		"port": port,
		"urls": urls,
	}


@app.get("/api/files", response_class=JSONResponse)
def list_files():
	if not SHARED_DIR.exists():
		return []

	files = [p for p in SHARED_DIR.iterdir() if p.is_file()]
	files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
	return [file_metadata(p) for p in files]


@app.post("/api/upload", response_class=JSONResponse)
async def upload_files(files: list[UploadFile] = File(...)):
	if not files:
		raise HTTPException(status_code=400, detail="Nenhum arquivo enviado")

	saved = []
	for upload in files:
		if not upload.filename:
			continue

		safe_name = sanitize_filename(upload.filename)
		destination = unique_destination(safe_name)
		destination.parent.mkdir(parents=True, exist_ok=True)

		try:
			with destination.open("wb") as output:
				while True:
					chunk = await upload.read(UPLOAD_CHUNK_SIZE)
					if not chunk:
						break
					output.write(chunk)
		finally:
			await upload.close()

		saved.append(file_metadata(destination))

	if not saved:
		raise HTTPException(status_code=400, detail="Nenhum arquivo válido enviado")

	await event_hub.publish("files-changed")

	return {"saved": saved}


@app.get("/api/events")
async def events(request: Request):
	queue = await event_hub.subscribe()

	async def stream():
		try:
			while True:
				if await request.is_disconnected():
					break
				try:
					event = await asyncio.wait_for(queue.get(), timeout=SSE_EVENT_TIMEOUT_SECONDS)
					yield f"event: {event}\ndata: 1\n\n"
				except asyncio.TimeoutError:
					yield "event: ping\ndata: 1\n\n"
		finally:
			await event_hub.unsubscribe(queue)

	return StreamingResponse(stream(), media_type="text/event-stream")


@app.get("/files/{filename}")
def download_file(filename: str):
	_, path = get_shared_file_path(filename)
	if not path.exists() or not path.is_file():
		raise HTTPException(status_code=404, detail="Arquivo não encontrado")

	return FileResponse(path=str(path), filename=path.name, media_type="application/octet-stream")


@app.delete("/api/files/{filename}", response_class=JSONResponse)
async def delete_file(filename: str):
	safe_name, path = get_shared_file_path(filename)
	if not path.exists() or not path.is_file():
		raise HTTPException(status_code=404, detail="Arquivo não encontrado")

	try:
		path.unlink()
	except PermissionError:
		raise HTTPException(status_code=409, detail="Arquivo em uso")
	except OSError:
		raise HTTPException(status_code=500, detail="Falha ao remover arquivo")

	await event_hub.publish("files-changed")
	return {"deleted": safe_name}


if __name__ == "__main__":
	import os
	import threading
	import webbrowser
	import uvicorn

	host = "0.0.0.0"
	port = int(os.environ.get("PORT", "8000"))
	url = f"http://127.0.0.1:{port}"
	threading.Timer(0.8, lambda: webbrowser.open(url)).start()
	uvicorn.run("main:app", host=host, port=port)
