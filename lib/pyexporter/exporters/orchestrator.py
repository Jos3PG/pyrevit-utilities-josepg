# -*- coding: utf-8 -*-
"""Orquestador de cola de previsualización (Manifest) y ejecución por lotes de PyExporter."""

import os
import time
import datetime

from pyexporter.models.naming_engine import (
    build_custom_filename,
    detect_collisions,
    sanitize_filename,
)
from pyexporter.exporters.img_exporter import get_image_extension


FORMAT_SUBFOLDERS = {
    "PDF": "PDF",
    "DWG": "DWG",
    "DXF": "DXF",
    "IMG": "IMG",
}

FORMAT_EXTENSIONS = {
    "PDF": ".pdf",
    "DWG": ".dwg",
    "DXF": ".dxf",
}


def _get_active_formats(formats_cfg):
    """Devuelve la lista ordenada de formatos activados en la pestaña Formato."""
    active = []
    if (formats_cfg.get("pdf") or {}).get("enabled"):
        active.append("PDF")
    if (formats_cfg.get("dwg") or {}).get("enabled"):
        active.append("DWG")
    if (formats_cfg.get("dxf") or {}).get("enabled"):
        active.append("DXF")
    if (formats_cfg.get("img") or {}).get("enabled"):
        active.append("IMG")
    return active


def _resolve_target_subfolder(base_dir, fmt, item, export_cfg):
    """Calcula el subdirectorio final según la configuración de carpetas."""
    parts = [base_dir]
    if export_cfg.get("subfolder_by_format"):
        parts.append(FORMAT_SUBFOLDERS.get(fmt, fmt))

    group_param = (export_cfg.get("subfolder_param") or "").strip()
    if group_param and item is not None:
        raw_val = (item.get("params") or {}).get(group_param, "")
        if not raw_val and group_param.lower() in ("discipline", "disciplina"):
            raw_val = item.get("discipline", "")
        elif not raw_val and group_param.lower() in ("revision", "current revision", "revisión"):
            raw_val = item.get("revision", "")
        clean_sub = sanitize_filename(raw_val) if raw_val else "Sin_{}".format(sanitize_filename(group_param))
        parts.append(clean_sub)

    return os.path.join(*parts)


def _apply_overwrite_policy(full_path, policy, reserved_paths):
    """Aplica política ante archivos existentes o colisiones internas en la cola."""
    if policy == "increment":
        base, ext = os.path.splitext(full_path)
        candidate = full_path
        counter = 1
        while candidate.lower() in reserved_paths or os.path.exists(candidate):
            candidate = u"{}_{}{}".format(base, counter, ext)
            counter += 1
        reserved_paths.add(candidate.lower())
        return candidate, False

    reserved_paths.add(full_path.lower())
    exists_on_disk = os.path.exists(full_path)
    will_skip = (policy == "skip") and exists_on_disk
    return full_path, will_skip


def build_export_manifest(selected_items, project_info, config, now_dt=None):
    """Genera el manifiesto exacto de previsualización (dry-run) antes de exportar.

    Args:
        selected_items (list): Lista de diccionarios de planos/vistas marcados.
        project_info (dict): Parámetros de ProjectInformation.
        config (dict): {
            "naming_tokens": [...],
            "formats": {"pdf": {...}, "dwg": {...}, "dxf": {...}, "img": {...}},
            "export": {"output_dir": str, "subfolder_by_format": bool,
                       "subfolder_param": str, "overwrite_policy": "overwrite"|"increment"|"skip"}
        }

    Returns:
        dict: {"tasks": [...], "summary": {"total_files": int, "warnings_count": int, "formats": [...]}}
    """
    dt = now_dt or datetime.datetime.now()
    naming_tokens = config.get("naming_tokens") or []
    formats_cfg = config.get("formats") or {}
    export_cfg = config.get("export") or {}
    output_dir = (export_cfg.get("output_dir") or "").strip() or os.path.join(os.path.expanduser("~"), "Desktop")
    policy = export_cfg.get("overwrite_policy", "overwrite")

    active_formats = _get_active_formats(formats_cfg)
    tasks = []
    reserved_paths = set()

    if not selected_items or not active_formats:
        return {
            "tasks": [],
            "summary": {
                "total_files": 0,
                "warnings_count": 0,
                "formats": active_formats,
            },
        }

    pdf_cfg = formats_cfg.get("pdf") or {}
    img_cfg = formats_cfg.get("img") or {}
    combine_pdf = bool(pdf_cfg.get("combine", False))

    # 1. Caso especial: PDF Combinado (1 archivo multipágina para toda la selección)
    if "PDF" in active_formats and combine_pdf:
        combined_raw = (pdf_cfg.get("combined_filename") or "").strip() or "PyExporter_Combinado"
        combined_base = sanitize_filename(combined_raw)
        target_dir = _resolve_target_subfolder(output_dir, "PDF", None, export_cfg)
        raw_path = os.path.join(target_dir, combined_base + ".pdf")
        final_path, will_skip = _apply_overwrite_policy(raw_path, policy, reserved_paths)

        warns = []
        if will_skip:
            warns.append("El archivo ya existe (se omitirá)")

        tasks.append({
            "task_id": "PDF_COMBINED",
            "is_combined": True,
            "element_id": selected_items[0].get("id"),
            "element_ids": [it.get("id") for it in selected_items],
            "kind": "batch",
            "number": "{} elem.".format(len(selected_items)),
            "element_name": "PDF Combinado ({} elementos)".format(len(selected_items)),
            "revision": "-",
            "paper_label": "Auto por plano",
            "format": "PDF",
            "file_name": os.path.basename(final_path),
            "target_dir": target_dir,
            "full_path": final_path,
            "missing_params": [],
            "will_skip": will_skip,
            "warnings": warns,
            "has_warning": len(warns) > 0,
            "item_meta": selected_items[0],
        })

    # 2. Tareas individuales por cada elemento seleccionado y formato activo
    individual_formats = [f for f in active_formats if not (f == "PDF" and combine_pdf)]
    for item in selected_items:
        name_res = build_custom_filename(item, project_info=project_info, tokens=naming_tokens, now_dt=dt)
        base_name = name_res["filename"]
        missing = name_res["missing_params"]

        for fmt in individual_formats:
            if fmt == "IMG":
                ext = get_image_extension(img_cfg.get("file_type", "PNG"))
            else:
                ext = FORMAT_EXTENSIONS.get(fmt, "." + fmt.lower())

            target_dir = _resolve_target_subfolder(output_dir, fmt, item, export_cfg)
            raw_path = os.path.join(target_dir, base_name + ext)
            final_path, will_skip = _apply_overwrite_policy(raw_path, policy, reserved_paths)

            warns = []
            if will_skip:
                warns.append("El archivo ya existe (se omitirá)")

            tasks.append({
                "task_id": "{}_{}".format(fmt, item.get("id")),
                "is_combined": False,
                "element_id": item.get("id"),
                "element_ids": [item.get("id")],
                "kind": item.get("kind", "sheet"),
                "number": item.get("number", ""),
                "element_name": item.get("name", ""),
                "revision": item.get("revision", ""),
                "paper_label": item.get("paper_label", ""),
                "format": fmt,
                "file_name": os.path.basename(final_path),
                "target_dir": target_dir,
                "full_path": final_path,
                "missing_params": list(missing),
                "will_skip": will_skip,
                "warnings": warns,
                "has_warning": len(warns) > 0,
                "item_meta": item,
            })

    detect_collisions(tasks)
    warnings_count = sum(1 for t in tasks if t.get("has_warning"))

    return {
        "tasks": tasks,
        "summary": {
            "total_files": len(tasks),
            "warnings_count": warnings_count,
            "formats": active_formats,
        },
    }


def execute_export_batch(doc, manifest_tasks, config, progress_callback=None):
    """Ejecuta secuencialmente en Revit todas las tareas del manifiesto y genera filas de reporte."""
    from pyexporter.exporters.pdf_exporter import export_single_pdf, export_combined_pdf
    from pyexporter.exporters.cad_exporter import export_single_cad
    from pyexporter.exporters.img_exporter import export_single_image

    formats_cfg = config.get("formats") or {}
    pdf_cfg = formats_cfg.get("pdf") or {}
    dwg_cfg = formats_cfg.get("dwg") or {}
    dxf_cfg = formats_cfg.get("dxf") or {}
    img_cfg = formats_cfg.get("img") or {}

    total = len(manifest_tasks or [])
    report_rows = []
    batch_start = time.time()

    ok_count = 0
    skip_count = 0
    err_count = 0

    for idx, task in enumerate(manifest_tasks or []):
        fmt = task.get("format", "")
        full_path = task.get("full_path", "")
        file_name = task.get("file_name", "")

        if progress_callback:
            progress_callback({
                "current": idx + 1,
                "total": total,
                "percent": int(round(((idx + 1) * 100.0) / max(1, total))),
                "current_file": file_name,
                "format": fmt,
            })

        t0 = time.time()
        ts_str = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        status = "success"
        message = "Exportado correctamente"
        size_kb = 0.0

        try:
            if task.get("will_skip"):
                status = "skipped"
                message = "Omitido por política (archivo existente)"
                skip_count += 1
            else:
                if fmt == "PDF":
                    if task.get("is_combined"):
                        out_path = export_combined_pdf(doc, task.get("element_ids", []), full_path, pdf_cfg)
                    else:
                        out_path = export_single_pdf(
                            doc, task.get("element_id"), full_path, pdf_cfg, item_meta=task.get("item_meta")
                        )
                elif fmt == "DWG":
                    cad_info = {}
                    out_path = export_single_cad(
                        doc,
                        task.get("element_id"),
                        "DWG",
                        full_path,
                        dwg_cfg,
                        item_meta=task.get("item_meta"),
                        result_info=cad_info,
                    )
                    if cad_info.get("note"):
                        message = cad_info["note"]
                elif fmt == "DXF":
                    cad_info = {}
                    out_path = export_single_cad(
                        doc,
                        task.get("element_id"),
                        "DXF",
                        full_path,
                        dxf_cfg,
                        item_meta=task.get("item_meta"),
                        result_info=cad_info,
                    )
                    if cad_info.get("note"):
                        message = cad_info["note"]
                elif fmt == "IMG":
                    out_path = export_single_image(doc, task.get("element_id"), full_path, img_cfg)
                else:
                    raise ValueError("Formato no soportado: {}".format(fmt))

                if out_path and os.path.exists(out_path):
                    size_kb = round(os.path.getsize(out_path) / 1024.0, 1)
                ok_count += 1
        except Exception as ex:
            status = "error"
            message = str(ex)
            err_count += 1

        duration_s = round(time.time() - t0, 2)
        report_rows.append({
            "timestamp": ts_str,
            "element_id": task.get("element_id", ""),
            "kind": task.get("kind", ""),
            "number": task.get("number", ""),
            "element_name": task.get("element_name", ""),
            "revision": task.get("revision", ""),
            "paper_label": task.get("paper_label", ""),
            "format": fmt,
            "file_name": file_name,
            "full_path": full_path,
            "size_kb": size_kb,
            "duration_s": duration_s,
            "status": status,
            "message": message,
        })

    total_duration_s = round(time.time() - batch_start, 2)
    return {
        "report_rows": report_rows,
        "summary": {
            "total": total,
            "success": ok_count,
            "skipped": skip_count,
            "errors": err_count,
            "total_duration_s": total_duration_s,
            "generated_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        },
    }
