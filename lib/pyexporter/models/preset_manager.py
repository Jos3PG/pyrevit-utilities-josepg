# -*- coding: utf-8 -*-
"""Gestor de Presets, Sets de Selección JSON y Reglas de Nomenclatura para PyExporter."""

import os
import json
import codecs
import datetime


def get_presets_dir():
    """Obtiene o crea el directorio de almacenamiento persistente de PyExporter."""
    base = os.getenv("APPDATA") or os.path.expanduser("~")
    target = os.path.join(base, "pyRevit_PyExporter")
    if not os.path.exists(target):
        try:
            os.makedirs(target)
        except Exception:
            pass
    return target


def get_presets_filepath():
    return os.path.join(get_presets_dir(), "pyexporter_presets.json")


def _default_store():
    return {
        "selection_sets": [],
        "naming_presets": [
            {
                "name": "Estándar (Número - Nombre)",
                "tokens": [
                    {"source": "element", "param": "Sheet Number", "prefix": "", "suffix": "", "separator": "-", "fallback": ""},
                    {"source": "element", "param": "Sheet Name", "prefix": "", "suffix": "", "separator": "", "fallback": ""},
                ],
            },
            {
                "name": "Entrega Formal (Proyecto - Número - Nombre - Rev)",
                "tokens": [
                    {"source": "project", "param": "Project Number", "prefix": "", "suffix": "", "separator": "-", "fallback": "PRJ"},
                    {"source": "element", "param": "Sheet Number", "prefix": "", "suffix": "", "separator": "-", "fallback": ""},
                    {"source": "element", "param": "Sheet Name", "prefix": "", "suffix": "", "separator": "_", "fallback": ""},
                    {"source": "element", "param": "Current Revision", "prefix": "Rev", "suffix": "", "separator": "", "fallback": "00"},
                ],
            },
            {
                "name": "Fecha + Número + Nombre",
                "tokens": [
                    {"source": "system", "param": "<Date:YYYYMMDD>", "prefix": "", "suffix": "", "separator": "_", "fallback": ""},
                    {"source": "element", "param": "Sheet Number", "prefix": "", "suffix": "", "separator": "-", "fallback": ""},
                    {"source": "element", "param": "Sheet Name", "prefix": "", "suffix": "", "separator": "", "fallback": ""},
                ],
            },
        ],
        "export_profiles": [],
        "recent_paths": [],
    }


def load_store(filepath=None):
    """Carga el almacén JSON completo de presets y sets."""
    path = filepath or get_presets_filepath()
    defaults = _default_store()
    if not os.path.exists(path):
        return defaults
    try:
        with codecs.open(path, "r", "utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return defaults
        for key, val in defaults.items():
            if key not in data or not isinstance(data[key], list):
                data[key] = val
        return data
    except Exception:
        return defaults


def save_store(store, filepath=None):
    """Guarda el almacén JSON completo en disco."""
    path = filepath or get_presets_filepath()
    parent = os.path.dirname(path)
    if parent and not os.path.exists(parent):
        os.makedirs(parent)
    with codecs.open(path, "w", "utf-8") as f:
        json.dump(store, f, indent=2, ensure_ascii=False)
    return path


def save_json_selection_set(name, selected_items, filepath=None):
    """Guarda o actualiza un Set de selección JSON con metadatos resilientes."""
    clean_name = (name or "").strip()
    if not clean_name:
        raise ValueError("El nombre del Set JSON no puede estar vacío.")

    store = load_store(filepath)
    serialized_items = []
    for it in selected_items or []:
        serialized_items.append({
            "id": it.get("id"),
            "kind": it.get("kind", "sheet"),
            "number": it.get("number", ""),
            "name": it.get("name", ""),
        })

    new_entry = {
        "name": clean_name,
        "source": "json",
        "count": len(serialized_items),
        "updated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "items": serialized_items,
    }

    sets_list = [s for s in store.get("selection_sets", []) if s.get("name") != clean_name]
    sets_list.append(new_entry)
    sets_list.sort(key=lambda x: x.get("name", "").lower())
    store["selection_sets"] = sets_list
    save_store(store, filepath)
    return store


def delete_json_selection_set(name, filepath=None):
    """Elimina un Set de selección JSON por su nombre."""
    clean_name = (name or "").strip()
    store = load_store(filepath)
    store["selection_sets"] = [s for s in store.get("selection_sets", []) if s.get("name") != clean_name]
    save_store(store, filepath)
    return store


def save_naming_preset(name, tokens, filepath=None):
    """Guarda o actualiza una fórmula de nomenclatura personalizada."""
    clean_name = (name or "").strip()
    if not clean_name:
        raise ValueError("El nombre del preset de nomenclatura no puede estar vacío.")
    store = load_store(filepath)
    presets = [p for p in store.get("naming_presets", []) if p.get("name") != clean_name]
    presets.append({"name": clean_name, "tokens": tokens or []})
    presets.sort(key=lambda x: x.get("name", "").lower())
    store["naming_presets"] = presets
    save_store(store, filepath)
    return store


def save_export_profile(name, config, filepath=None):
    """Guarda un perfil completo de configuración (nomenclatura + formatos + rutas)."""
    clean_name = (name or "").strip()
    if not clean_name:
        raise ValueError("El nombre del perfil no puede estar vacío.")
    store = load_store(filepath)
    profiles = [p for p in store.get("export_profiles", []) if p.get("name") != clean_name]
    profiles.append({
        "name": clean_name,
        "updated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "config": config or {},
    })
    profiles.sort(key=lambda x: x.get("name", "").lower())
    store["export_profiles"] = profiles
    save_store(store, filepath)
    return store


def delete_export_profile(name, filepath=None):
    clean_name = (name or "").strip()
    store = load_store(filepath)
    store["export_profiles"] = [p for p in store.get("export_profiles", []) if p.get("name") != clean_name]
    save_store(store, filepath)
    return store


def add_recent_path(folder_path, filepath=None, max_items=8):
    """Registra una ruta de exportación reciente."""
    clean_path = (folder_path or "").strip()
    if not clean_path:
        return load_store(filepath)
    store = load_store(filepath)
    recents = [p for p in store.get("recent_paths", []) if p.lower() != clean_path.lower()]
    recents.insert(0, clean_path)
    store["recent_paths"] = recents[:max_items]
    save_store(store, filepath)
    return store


def export_profile_to_file(target_json_path, data_dict):
    """Exporta un Set o Perfil completo a un archivo JSON externo compartible."""
    with codecs.open(target_json_path, "w", "utf-8") as f:
        json.dump(data_dict, f, indent=2, ensure_ascii=False)
    return target_json_path


def import_profile_from_file(source_json_path):
    """Lee un Set o Perfil desde un archivo JSON externo."""
    with codecs.open(source_json_path, "r", "utf-8") as f:
        return json.load(f)
