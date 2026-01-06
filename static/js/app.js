const KIB = 1024;
const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];
const FLASH_DURATION_MS = 1000;
const FALLBACK_POLL_INTERVAL_MS = 30000;
const UPLOAD_MAX_DISPLAY_PERCENT = 99;


const escapeHtml = (() => {
	const div = document.createElement("div");
	return (text) => {
		div.textContent = text ?? "";
		return div.innerHTML;
	};
})();


function formatBytesInternal(bytes, trimTrailingZeros) {
	if (!Number.isFinite(bytes)) return "-";
	if (bytes === 0) return "0 B";
	const i = Math.min(Math.floor(Math.log(bytes) / Math.log(KIB)), BYTE_UNITS.length - 1);
	const value = bytes / Math.pow(KIB, i);
	const digits = i === 0 ? 0 : value >= 10 ? 1 : 2;
	const fixed = value.toFixed(digits);
	const text = trimTrailingZeros ? fixed.replace(/\.0+$|(?<=\.[0-9]*[1-9])0+$/g, "") : fixed;
	return `${text} ${BYTE_UNITS[i]}`;
}


function formatBytes(bytes) {
	return formatBytesInternal(bytes, false);
}


function formatBytesShort(bytes) {
	return formatBytesInternal(bytes, true);
}


function formatDateTimeBr(isoString) {
	if (!isoString) return "-";
	const date = new Date(String(isoString));
	if (Number.isNaN(date.getTime())) return String(isoString);

	const parts = new Intl.DateTimeFormat("pt-BR", {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	}).formatToParts(date);

	const map = Object.create(null);
	for (const part of parts) {
		if (part.type === "literal") continue;
		map[part.type] = part.value;
	}

	const day = map.day || "00";
	const month = map.month || "00";
	const year = map.year || "0000";
	const hour = map.hour || "00";
	const minute = map.minute || "00";
	const second = map.second || "00";

	return `${hour}:${minute}:${second} - ${day}/${month}/${year}`;
}


function computeFilesSignature(files) {
	if (!Array.isArray(files)) return "";
	return files
		.map((f) => `${String(f?.name || "")}|${String(f?.size_bytes ?? "")}|${String(f?.modified_utc || "")}`)
		.join("\n");
}


function setStatus(message, bootstrapTextClass) {
	const status = document.getElementById("status");
	if (!status) return;
	if (!message) {
		status.innerHTML = "";
		return;
	}
	const cls = bootstrapTextClass ? String(bootstrapTextClass) : "";
	status.innerHTML = `<span class="fw-semibold ${cls}">${escapeHtml(String(message))}</span>`;
}


function buildUploadStatusHtml(phase, phaseClass, loadedText, totalText, speedText, etaText) {
	const safePhase = escapeHtml(String(phase));
	const safeLoaded = escapeHtml(String(loadedText));
	const safeTotal = totalText ? escapeHtml(String(totalText)) : null;
	const safeSpeed = escapeHtml(String(speedText));
	const safeEta = escapeHtml(String(etaText));

	if (!safeTotal) {
		return `<span class="fw-semibold ${phaseClass}">${safePhase}</span><br>Enviado: ${safeLoaded}<br>Velocidade: ${safeSpeed}<br>Tempo restante: ${safeEta}`;
	}
	return `<span class="fw-semibold ${phaseClass}">${safePhase}</span><br>Progresso: ${safeLoaded} de ${safeTotal}<br>Velocidade: ${safeSpeed}<br>Tempo restante: ${safeEta}`;
}


function formatEta(seconds) {
	if (!Number.isFinite(seconds) || seconds < 0) return "-";
	const totalSeconds = Math.max(0, Math.round(seconds));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const secs = totalSeconds % 60;
	if (hours > 0) return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
	return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}


function setUploadProgress(visible, percent, label) {
	const wrap = document.getElementById("uploadProgressWrap");
	const bar = document.getElementById("uploadProgressBar");
	if (!wrap || !bar) return;

	if (!visible) {
		wrap.classList.add("d-none");
		bar.style.width = "0%";
		bar.textContent = "0%";
		wrap.setAttribute("aria-valuenow", "0");
		return;
	}

	wrap.classList.remove("d-none");
	const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
	bar.style.width = `${pct}%`;
	bar.textContent = label ? String(label) : `${pct}%`;
	wrap.setAttribute("aria-valuenow", String(pct));
}


function uploadWithProgress(formData, onProgress) {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		xhr.open("POST", "/api/upload", true);
		xhr.responseType = "json";

		xhr.upload.addEventListener("progress", (event) => {
			if (typeof onProgress !== "function") return;
			if (!event.lengthComputable) {
				onProgress({ percent: null, loaded: event.loaded, total: null });
				return;
			}
			const percent = event.total > 0 ? (event.loaded / event.total) * 100 : 0;
			onProgress({ percent, loaded: event.loaded, total: event.total });
		});

		xhr.addEventListener("load", () => {
			const status = xhr.status;
			const payload = xhr.response ?? null;
			if (status >= 200 && status < 300) {
				resolve(payload);
				return;
			}

			let message = "Falha na requisição";
			if (payload && typeof payload === "object" && payload.detail) message = String(payload.detail);
			reject(new Error(message));
		});

		xhr.addEventListener("error", () => {
			reject(new Error("Erro de rede"));
		});

		xhr.send(formData);
	});
}


async function fetchJson(url, options) {
	const response = await fetch(url, options);
	const contentType = response.headers.get("content-type") || "";
	const isJson = contentType.includes("application/json");
	const payload = isJson ? await response.json() : await response.text();
	if (!response.ok) {
		const message = isJson && payload && payload.detail ? payload.detail : "Falha na requisição";
		throw new Error(message);
	}
	return payload;
}


let lastFilesSignature = null;
let refreshInFlight = false;
let fallbackPollTimerId = null;


function flashRefreshButton(button) {
	if (!(button instanceof HTMLButtonElement)) return;
	const spinner = document.getElementById("refreshSpinner");

	const previousTimer = button.dataset.flashTimerId ? Number(button.dataset.flashTimerId) : null;
	if (Number.isFinite(previousTimer)) window.clearTimeout(previousTimer);

	button.classList.add("active", "shadow-sm");
	if (spinner) {
		spinner.classList.remove("d-none");
		spinner.setAttribute("aria-hidden", "false");
	}

	const timerId = window.setTimeout(() => {
		button.classList.remove("active", "shadow-sm");
		if (spinner) {
			spinner.classList.add("d-none");
			spinner.setAttribute("aria-hidden", "true");
		}
		delete button.dataset.flashTimerId;
	}, FLASH_DURATION_MS);

	button.dataset.flashTimerId = String(timerId);
}


async function refreshFiles(options) {
	const filesBody = document.getElementById("filesBody");
	const count = document.getElementById("count");

	const silent = Boolean(options?.silent);
	const onlyIfChanged = Boolean(options?.onlyIfChanged);

	refreshInFlight = true;

	if (!silent) setStatus("Carregando...", "text-primary");

	try {
		const files = await fetchJson("/api/files", { cache: "no-store" });
		const signature = computeFilesSignature(files);
		if (onlyIfChanged && lastFilesSignature !== null && signature === lastFilesSignature) {
			if (!silent) setStatus("", "");
			return;
		}

		lastFilesSignature = signature;
		filesBody.innerHTML = "";
		count.textContent = "";
		count.textContent = `${files.length} arquivo(s)`;

		if (!files.length) {
			filesBody.innerHTML = `<tr><td colspan="4" class="text-body-secondary">Nenhum arquivo encontrado.</td></tr>`;
			if (!silent) setStatus("", "");
			return;
		}

		for (const file of files) {
			const name = String(file.name || "");
			const size = formatBytes(Number(file.size_bytes));
			const modified = formatDateTimeBr(file.modified_utc);
			const href = `/files/${encodeURIComponent(name)}`;

			const row = document.createElement("tr");
			row.innerHTML = `
				<td class="text-truncate" style="max-width: 420px;">${escapeHtml(name)}</td>
				<td class="text-end">${escapeHtml(size)}</td>
				<td class="text-end"><span class="text-body-secondary">${escapeHtml(modified)}</span></td>
				<td class="text-end">
					<div class="d-inline-grid gap-1">
						<a class="btn btn-sm btn-outline-success btn-download" href="${href}">Baixar</a>
						<button class="btn btn-sm btn-danger" type="button" data-action="delete" data-name="${escapeHtml(name)}">Remover</button>
					</div>
				</td>
			`;
			filesBody.appendChild(row);
		}

		if (!silent) setStatus("", "");
	} catch (error) {
		if (!silent) setStatus(error instanceof Error ? error.message : "Erro ao carregar", "text-danger");
		filesBody.innerHTML = `<tr><td colspan="4" class="text-danger">Falha ao listar arquivos.</td></tr>`;
	} finally {
		refreshInFlight = false;
	}
}


function startFallbackPolling() {
	if (fallbackPollTimerId !== null) return;
	fallbackPollTimerId = window.setInterval(() => {
		refreshFiles({ silent: true, onlyIfChanged: true });
	}, FALLBACK_POLL_INTERVAL_MS);
}


function setupLiveUpdates() {
	if (typeof EventSource === "undefined") {
		startFallbackPolling();
		return;
	}

	const source = new EventSource("/api/events");
	source.addEventListener("files-changed", () => {
		refreshFiles({ silent: true, onlyIfChanged: true });
	});
	source.addEventListener("ping", () => {});
	source.addEventListener("error", () => {
		source.close();
		startFallbackPolling();
	});
}


async function handleUpload(event) {
	event.preventDefault();
	const fileInput = document.getElementById("fileInput");
	const files = fileInput.files;
	if (!files || files.length === 0) {
		setStatus("Selecione pelo menos um arquivo.", "text-warning");
		return;
	}

	await uploadFileList(files, { clearInput: true });
}


async function uploadFileList(files, options) {
	const status = document.getElementById("status");
	const uploadBtn = document.getElementById("uploadBtn");
	const fileInput = document.getElementById("fileInput");
	const chosenFilesText = document.getElementById("chosenFilesText");

	let lastSampleTime = performance.now();
	let lastSampleLoaded = 0;
	let smoothedSpeedBps = 0;

	const formData = new FormData();
	for (const file of files) {
		formData.append("files", file, file.name);
	}

	uploadBtn.disabled = true;
	status.innerHTML = `<span class="fw-semibold text-primary">Enviando...</span>`;
	setUploadProgress(true, 0);

	try {
		await uploadWithProgress(formData, ({ percent, loaded, total }) => {
			const now = performance.now();
			const dt = (now - lastSampleTime) / 1000;
			if (dt > 0) {
				const delta = Math.max(0, loaded - lastSampleLoaded);
				const instant = delta / dt;
				smoothedSpeedBps = smoothedSpeedBps === 0 ? instant : smoothedSpeedBps * 0.85 + instant * 0.15;
				lastSampleTime = now;
				lastSampleLoaded = loaded;
			}

			const speedText = smoothedSpeedBps > 0 ? `${formatBytesShort(smoothedSpeedBps)}/s` : "-";
			const etaSeconds = total && smoothedSpeedBps > 0 ? (Math.max(0, total - loaded) / smoothedSpeedBps) : NaN;
			const etaText = formatEta(etaSeconds);

			if (percent === null || total === null) {
				setUploadProgress(true, 0);
				status.innerHTML = buildUploadStatusHtml(
					"Enviando...",
					"text-primary",
					formatBytesShort(loaded),
					null,
					speedText,
					etaText
				);
				return;
			}
			const rawPercent = Number(percent);
			const displayPercent = Number.isFinite(rawPercent) ? Math.min(UPLOAD_MAX_DISPLAY_PERCENT, Math.max(0, Math.floor(rawPercent))) : 0;
			setUploadProgress(true, displayPercent);
			if (rawPercent >= 100) {
				status.innerHTML = buildUploadStatusHtml(
					"Finalizando...",
					"text-warning",
					formatBytesShort(loaded),
					formatBytesShort(total),
					speedText,
					etaText
				);
				return;
			}
			status.innerHTML = buildUploadStatusHtml(
				"Enviando...",
				"text-primary",
				formatBytesShort(loaded),
				formatBytesShort(total),
				speedText,
				etaText
			);
		});
		if (options?.clearInput) {
			fileInput.value = "";
			if (chosenFilesText) chosenFilesText.textContent = "Nenhum arquivo selecionado";
		}
		setUploadProgress(true, 100, "100%");
		status.innerHTML = `<span class="fw-semibold text-success">Concluído</span>`;
		await refreshFiles();
	} catch (error) {
		status.innerHTML = `<span class="fw-semibold text-danger">${escapeHtml(error instanceof Error ? error.message : "Falha no upload")}</span>`;
	} finally {
		setUploadProgress(false);
		uploadBtn.disabled = false;
	}
}


function updateChosenFilesText(fileList) {
	const chosenFilesText = document.getElementById("chosenFilesText");
	if (!chosenFilesText) return;
	if (!fileList || fileList.length === 0) {
		chosenFilesText.textContent = "Nenhum arquivo selecionado";
		return;
	}
	if (fileList.length === 1) {
		chosenFilesText.textContent = fileList[0].name || "1 arquivo selecionado";
		return;
	}
	chosenFilesText.textContent = `${fileList.length} arquivos selecionados`;
}


function setupDragAndDrop() {
	const overlay = document.getElementById("dropOverlay");
	let dragDepth = 0;

	const show = () => {
		if (!overlay) return;
		overlay.classList.remove("d-none");
		overlay.setAttribute("aria-hidden", "false");
	};

	const hide = () => {
		if (!overlay) return;
		overlay.classList.add("d-none");
		overlay.setAttribute("aria-hidden", "true");
	};

	const isFileDrag = (event) => {
		const types = event?.dataTransfer?.types;
		if (!types) return false;
		return Array.from(types).includes("Files");
	};

	document.addEventListener("dragenter", (event) => {
		if (!isFileDrag(event)) return;
		event.preventDefault();
		dragDepth += 1;
		show();
	});

	document.addEventListener("dragover", (event) => {
		if (!isFileDrag(event)) return;
		event.preventDefault();
	});

	document.addEventListener("dragleave", (event) => {
		if (!isFileDrag(event)) return;
		event.preventDefault();
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) hide();
	});

	document.addEventListener("drop", async (event) => {
		if (!isFileDrag(event)) return;
		event.preventDefault();
		dragDepth = 0;
		hide();

		const files = event.dataTransfer?.files;
		if (!files || files.length === 0) return;
		await uploadFileList(files, { clearInput: false });
	});
}


async function deleteFileByName(name) {
	try {
		setStatus("Removendo...", "text-warning");
		await fetchJson(`/api/files/${encodeURIComponent(String(name))}`, { method: "DELETE" });
		setStatus("Arquivo removido.", "text-success");
		await refreshFiles();
	} catch (error) {
		setStatus(error instanceof Error ? error.message : "Falha ao remover", "text-danger");
	}
}


function renderServerInfo(info) {
	const el = document.getElementById("serverInfo");
	if (!el) return;

	const urls = Array.isArray(info?.urls) ? info.urls : [];
	const hostname = String(info?.hostname || "");
	const ips = Array.isArray(info?.ips) ? info.ips : [];

	const items = [];
	if (hostname) items.push(`<div class="small text-body-secondary">Hostname: <strong>${escapeHtml(hostname)}</strong></div>`);
	if (ips.length) items.push(`<div class="small text-body-secondary">IP: <strong>${escapeHtml(ips.join(", "))}</strong></div>`);

	if (urls.length) {
		const links = urls
			.map((u) => {
				const safe = String(u);
				const href = safe;
				return `<li class="mb-1"><a href="${href}" target="_blank" rel="noopener">${escapeHtml(safe)}</a></li>`;
			})
			.join("");
		items.push(`<div class="mt-2"><div class="fw-semibold">Acesse por:</div><ul class="mb-0 ps-3">${links}</ul></div>`);
	}

	el.innerHTML = items.length ? items.join("") : "Não foi possível determinar endereços de acesso.";
}


async function loadServerInfo() {
	try {
		const info = await fetchJson("/api/server-info");
		renderServerInfo(info);
	} catch {
		const el = document.getElementById("serverInfo");
		if (el) el.textContent = "Não foi possível carregar endereços de acesso.";
	}
}


document.addEventListener("DOMContentLoaded", () => {
	const uploadForm = document.getElementById("uploadForm");
	const refreshBtn = document.getElementById("refreshBtn");
	const filesBody = document.getElementById("filesBody");
	const fileInput = document.getElementById("fileInput");
	const chooseFilesBtn = document.getElementById("chooseFilesBtn");

	uploadForm.addEventListener("submit", handleUpload);
	refreshBtn.addEventListener("click", () => {
		flashRefreshButton(refreshBtn);
		refreshFiles();
	});
	loadServerInfo();

	refreshFiles();
	setupLiveUpdates();
	setupDragAndDrop();

	chooseFilesBtn.addEventListener("click", () => {
		fileInput.click();
	});
	fileInput.addEventListener("change", () => {
		updateChosenFilesText(fileInput.files);
	});
	updateChosenFilesText(fileInput.files);

	filesBody.addEventListener("click", async (event) => {
		const target = event.target;
		if (!(target instanceof HTMLElement)) return;
		if (target.dataset.action !== "delete") return;
		const name = target.dataset.name || "";
		if (!name) return;
		const ok = window.confirm(`Tem certeza que deseja remover "${name}" do servidor?`);
		if (!ok) return;
		await deleteFileByName(name);
	});
});
