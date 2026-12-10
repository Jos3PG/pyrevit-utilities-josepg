# -*- coding: utf-8 -*-
"""Motor de nomenclatura dinámica por parámetros y validación de colisiones.

Evalúa reglas compuestas por tokens ordenados:
    {"source": "element"|"project"|"system"|"text",
     "param": "Sheet Number",
     "prefix": "",
     "suffix": "",
     "separator": "-",
     "fallback": ""}
"""

import re
import datetime

try:
    _text_type = unicode
except NameError:
    _text_type = str

# Caracteres prohibidos en nombres de archivo de Windows y caracteres de control
_ILLEGAL_CHARS_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
_MULTI_SPACE_RE = re.compile(r'\s+')

RESERVED_WINDOWS_NAMES = set([
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
])

DEFAULT_SHEET_TOKENS = [
    {"source": "element", "param": "Sheet Number", "prefix": "", "suffix": "", "separator": "-", "fallback": ""},
    {"source": "element", "param": "Sheet Name", "prefix": "", "suffix": "", "separator": "", "fallback": ""},
]

DEFAULT_VIEW_TOKENS = [
    {"source": "element", "param": "View Type", "prefix": "", "suffix": "", "separator": "-", "fallback": ""},
    {"source": "element", "param": "View Name", "prefix": "", "suffix": "", "separator": "", "fallback": ""},
]


def _to_text(value):
    """Convierte cualquier valor a texto unicode/str de forma segura."""
    if value is None:
        return u""
    if isinstance(value, _text_type):
        return value
    try:
        return _text_type(value)
    except Exception:
        try:
            return _text_type(str(value))
        except Exception:
            return u""


def sanitize_filename(name, replacement=u"_", max_length=180):
    """Limpia caracteres inválidos para nombres de archivo en Windows."""
    text = _to_text(name)
    text = _ILLEGAL_CHARS_RE.sub(replacement, text)
    text = _MULTI_SPACE_RE.sub(u" ", text).strip()
    # Windows no permite terminar nombres de archivo en punto o espacio
    text = text.rstrip(u". ")
    if not text:
        return u"Sin_Nombre"
    if text.upper() in RESERVED_WINDOWS_NAMES:
        text = u"_" + text
    if max_length and len(text) > max_length:
        text = text[:max_length].rstrip(u". ")
    return text or u"Sin_Nombre"


def resolve_token_value(token, item, project_info=None, now_dt=None):
    """Resuelve el valor crudo de un token individual para un plano o vista."""
    source = (token.get("source") or "element").lower()
    param_name = _to_text(token.get("param") or "")
    fallback = _to_text(token.get("fallback") or "")

    raw_val = u""
    if source == "text":
        raw_val = param_name
    elif source == "project":
        p_info = project_info or {}
        raw_val = _lookup_param_ci(p_info, param_name)
    elif source == "system":
        dt = now_dt or datetime.datetime.now()
        key_upper = param_name.strip().upper()
        if key_upper in ("DATE", "<DATE:YYYY-MM-DD>", "DATE:YYYY-MM-DD"):
            raw_val = dt.strftime("%Y-%m-%d")
        elif key_upper in ("<DATE:YYYYMMDD>", "DATE:YYYYMMDD"):
            raw_val = dt.strftime("%Y%m%d")
        elif key_upper in ("<DATE:DD-MM-YYYY>", "DATE:DD-MM-YYYY"):
            raw_val = dt.strftime("%d-%m-%Y")
        elif key_upper in ("TIME", "<TIME:HHMM>", "TIME:HHMM"):
            raw_val = dt.strftime("%H%M")
        elif key_upper in ("<PAPERSIZE>", "PAPERSIZE"):
            raw_val = _to_text(item.get("paper_size") or "")
        elif key_upper in ("<ORIENTATION>", "ORIENTATION"):
            raw_val = _to_text(item.get("orientation") or "")
        elif key_upper in ("<KIND>", "KIND"):
            raw_val = u"Plano" if item.get("kind") == "sheet" else u"Vista"
        else:
            raw_val = param_name
    else:
        # Fuente: elemento (plano o vista)
        item_params = item.get("params") or {}
        raw_val = _lookup_param_ci(item_params, param_name)
        if not raw_val:
            # Alias rápidos directos del objeto item
            low = param_name.lower()
            if low in ("sheet number", "número", "numero"):
                raw_val = _to_text(item.get("number") or "")
            elif low in ("sheet name", "view name", "nombre"):
                raw_val = _to_text(item.get("name") or "")
            elif low in ("current revision", "revisión", "revision"):
                raw_val = _to_text(item.get("revision") or "")
            elif low in ("discipline", "disciplina"):
                raw_val = _to_text(item.get("discipline") or "")
            elif low in ("view scale", "scale", "escala"):
                raw_val = _to_text(item.get("scale") or "")
            elif low in ("view type", "tipo"):
                raw_val = _to_text(item.get("view_type") or "")

    if not raw_val and fallback:
        raw_val = fallback

    return _to_text(raw_val).strip()


def _lookup_param_ci(params_dict, target_name):
    """Busca un parámetro en un diccionario por coincidencia exacta y luego insensible a mayúsculas."""
    if not params_dict or not target_name:
        return u""
    if target_name in params_dict:
        return _to_text(params_dict[target_name]).strip()
    t_low = target_name.lower()
    for k, v in params_dict.items():
        if _to_text(k).lower() == t_low:
            val = _to_text(v).strip()
            if val:
                return val
    return u""


def build_custom_filename(item, project_info=None, tokens=None, now_dt=None):
    """Construye el nombre de archivo personalizado (sin extensión) para un plano/vista.

    Returns:
        dict: {
            "filename": str (nombre sanitizado),
            "missing_params": list of str (parámetros cuyo valor estuvo vacío sin fallback)
        }
    """
    active_tokens = tokens
    if not active_tokens:
        active_tokens = DEFAULT_SHEET_TOKENS if item.get("kind") == "sheet" else DEFAULT_VIEW_TOKENS

    dt = now_dt or datetime.datetime.now()
    segments = []
    missing_params = []

    for tok in active_tokens:
        val = resolve_token_value(tok, item, project_info=project_info, now_dt=dt)
        sep = _to_text(tok.get("separator") or "")
        prefix = _to_text(tok.get("prefix") or "")
        suffix = _to_text(tok.get("suffix") or "")

        if not val:
            p_name = _to_text(tok.get("param") or "")
            if p_name and (tok.get("source") or "element") != "text":
                missing_params.append(p_name)
            continue

        part_text = u"{}{}{}".format(prefix, val, suffix)
        segments.append((part_text, sep))

    if not segments:
        fallback_base = u"{}-{}".format(item.get("number", ""), item.get("name", "")) if item.get("number") else item.get("name", "Export")
        return {
            "filename": sanitize_filename(fallback_base),
            "missing_params": missing_params,
        }

    # Unir segmentos aplicando el separador únicamente entre segmentos no vacíos
    assembled = []
    last_idx = len(segments) - 1
    for idx, (part_text, sep) in enumerate(segments):
        assembled.append(part_text)
        if idx < last_idx and sep:
            assembled.append(sep)

    raw_name = u"".join(assembled)
    clean_name = sanitize_filename(raw_name)

    return {
        "filename": clean_name,
        "missing_params": missing_params,
    }


def preview_names(items, project_info=None, tokens=None, now_dt=None):
    """Calcula en lote los nombres personalizados de todos los elementos."""
    dt = now_dt or datetime.datetime.now()
    results = {}
    for item in items or []:
        res = build_custom_filename(item, project_info=project_info, tokens=tokens, now_dt=dt)
        results[item.get("id")] = res
    return results


def detect_collisions(manifest_items):
    """Detecta colisiones de ruta final, rutas largas (>255) y parámetros faltantes.

    Mutará/devolverá la lista con el campo 'warnings' enriquecido en cada entrada.
    """
    seen_paths = {}
    for idx, entry in enumerate(manifest_items):
        warnings = list(entry.get("warnings") or [])
        full_path = _to_text(entry.get("full_path") or "")
        norm_key = full_path.lower()

        if len(full_path) > 255:
            warnings.append("Ruta supera 255 caracteres ({})".format(len(full_path)))

        if entry.get("missing_params"):
            warnings.append("Parámetros vacíos: {}".format(", ".join(entry["missing_params"])))

        if norm_key in seen_paths:
            warnings.append("Nombre de archivo duplicado en la cola")
            # También advertir a la primera aparición
            first_idx = seen_paths[norm_key]
            first_warns = manifest_items[first_idx].setdefault("warnings", [])
            if "Nombre de archivo duplicado en la cola" not in first_warns:
                first_warns.append("Nombre de archivo duplicado en la cola")
            manifest_items[first_idx]["has_warning"] = True
        else:
            seen_paths[norm_key] = idx

        entry["warnings"] = warnings
        entry["has_warning"] = len(warnings) > 0

    return manifest_items
