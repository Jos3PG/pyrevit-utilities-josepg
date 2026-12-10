# -*- coding: utf-8 -*-
"""Motor de exportación de Imágenes (PNG, JPEG, TIFF, BMP) y miniaturas de vista previa."""

import os
import shutil
import base64
import tempfile

try:
    from pyrevit import DB
    from System.Collections.Generic import List
except ImportError:
    DB = None
    List = None

from revit_queries.sheets_and_views import make_element_id

IMAGE_EXTENSIONS = {
    "PNG": ".png",
    "JPEGLossless": ".jpg",
    "JPEGMedium": ".jpg",
    "JPEGSmallest": ".jpg",
    "TIFF": ".tif",
    "BMP": ".bmp",
}


def _resolve_enum(enum_cls, name, default_member):
    if enum_cls is None:
        return None
    if name and hasattr(enum_cls, name):
        return getattr(enum_cls, name)
    if default_member and hasattr(enum_cls, default_member):
        return getattr(enum_cls, default_member)
    return None


def get_image_extension(file_type_key):
    return IMAGE_EXTENSIONS.get(file_type_key or "PNG", ".png")


def build_image_export_options(element_id, temp_base_path, img_cfg):
    """Construye DB.ImageExportOptions según las opciones estilo ProSheets."""
    if DB is None:
        raise RuntimeError("Revit API (DB) no disponible.")

    cfg = img_cfg or {}
    opts = DB.ImageExportOptions()
    opts.ExportRange = DB.ExportRange.SetOfViews
    opts.FilePath = temp_base_path

    view_ids = List[DB.ElementId]()
    view_ids.Add(make_element_id(element_id))
    opts.SetViewsAndSheets(view_ids)

    # Tipo de archivo
    ftype_key = cfg.get("file_type", "PNG")
    ftype_enum = _resolve_enum(DB.ImageFileType, ftype_key, "PNG")
    if ftype_enum is not None:
        opts.HLRandWFViewsFileType = ftype_enum
        opts.ShadowViewsFileType = ftype_enum

    # Dimensionado (FitToPage por píxeles vs Zoom %)
    zoom_mode = cfg.get("zoom_mode", "FitToPage")
    if zoom_mode == "Zoom":
        opts.ZoomType = _resolve_enum(DB.ZoomFitType, "Zoom", "FitToPage")
        try:
            opts.Zoom = max(1, min(100, int(cfg.get("zoom_percentage", 100) or 100)))
        except Exception:
            opts.Zoom = 100
    else:
        opts.ZoomType = _resolve_enum(DB.ZoomFitType, "FitToPage", "FitToPage")
        try:
            opts.PixelSize = max(100, min(16000, int(cfg.get("pixel_size", 2400) or 2400)))
        except Exception:
            opts.PixelSize = 2400
        fit_dir = cfg.get("fit_direction", "Horizontal")
        dir_enum = _resolve_enum(DB.FitDirectionType, fit_dir, "Horizontal")
        if dir_enum is not None:
            opts.FitDirection = dir_enum

    # Resolución DPI
    dpi_key = cfg.get("resolution", "DPI_150")
    dpi_enum = _resolve_enum(DB.ImageResolution, dpi_key, "DPI_150")
    if dpi_enum is not None:
        opts.ImageResolution = dpi_enum

    return opts


def export_single_image(doc, element_id, target_full_path, img_cfg):
    """Exporta un plano o vista como imagen garantizando el nombre exacto de salida."""
    target_dir = os.path.dirname(target_full_path)
    if target_dir and not os.path.exists(target_dir):
        os.makedirs(target_dir)

    ext = get_image_extension((img_cfg or {}).get("file_type", "PNG"))
    temp_dir = tempfile.mkdtemp(prefix="pyexporter_img_")
    try:
        temp_base = os.path.join(temp_dir, "preview_img")
        opts = build_image_export_options(element_id, temp_base, img_cfg)
        doc.ExportImage(opts)

        # Revit añade sufijos automáticos al nombre; localizamos la imagen generada
        candidates = [
            f for f in os.listdir(temp_dir)
            if f.lower().endswith((".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"))
        ]
        if not candidates:
            raise RuntimeError("Revit no generó el archivo de imagen esperado.")

        src_path = os.path.join(temp_dir, candidates[0])
        # Asegurar extensión correcta si no coincidiera
        if not target_full_path.lower().endswith(ext):
            target_full_path = os.path.splitext(target_full_path)[0] + ext
        if os.path.exists(target_full_path):
            os.remove(target_full_path)
        shutil.move(src_path, target_full_path)
        return target_full_path
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def generate_preview_thumbnail(doc, element_id, pixel_size=900):
    """Renderiza una miniatura PNG rápida en carpeta temporal y devuelve un data URI base64."""
    if doc is None or DB is None:
        return None
    temp_dir = tempfile.mkdtemp(prefix="pyexporter_thumb_")
    try:
        temp_base = os.path.join(temp_dir, "thumb")
        opts = build_image_export_options(
            element_id,
            temp_base,
            {
                "file_type": "PNG",
                "zoom_mode": "FitToPage",
                "pixel_size": pixel_size,
                "fit_direction": "Horizontal",
                "resolution": "DPI_72",
            },
        )
        doc.ExportImage(opts)
        candidates = [f for f in os.listdir(temp_dir) if f.lower().endswith(".png")]
        if not candidates:
            return None
        img_path = os.path.join(temp_dir, candidates[0])
        with open(img_path, "rb") as f:
            b64_bytes = base64.b64encode(f.read())
        b64_str = b64_bytes.decode("ascii") if isinstance(b64_bytes, bytes) else str(b64_bytes)
        return "data:image/png;base64," + b64_str
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
