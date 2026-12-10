# -*- coding: utf-8 -*-
"""Generador de reportes de exportación en CSV (UTF-8 BOM) y HTML para PyExporter."""

import os
import codecs
import datetime

try:
    _text_type = unicode
except NameError:
    _text_type = str


def _escape_html(val):
    text = _text_type(val if val is not None else u"")
    return (
        text.replace(u"&", u"&amp;")
        .replace(u"<", u"&lt;")
        .replace(u">", u"&gt;")
        .replace(u'"', u"&quot;")
    )


def _csv_cell(val, delimiter=u";"):
    if val is None:
        val = u""
    text = _text_type(val).replace(u"\r\n", u" ").replace(u"\n", u" ").replace(u"\r", u" ")
    if delimiter in text or u'"' in text:
        return u'"{}"'.format(text.replace(u'"', u'""'))
    return text


def build_report_csv_content(report_rows, delimiter=u";"):
    """Construye el contenido CSV listo para Excel (delimitador ';' por defecto)."""
    headers = [
        u"Fecha_Hora",
        u"Element_ID",
        u"Tipo",
        u"Numero",
        u"Nombre_Elemento",
        u"Revision",
        u"Tamano_Papel",
        u"Formato",
        u"Nombre_Archivo",
        u"Ruta_Completa",
        u"Tamano_KB",
        u"Duracion_s",
        u"Estado",
        u"Mensaje",
    ]
    lines = [delimiter.join(headers)]
    for row in report_rows or []:
        vals = [
            row.get("timestamp", ""),
            row.get("element_id", ""),
            row.get("kind", ""),
            row.get("number", ""),
            row.get("element_name", ""),
            row.get("revision", ""),
            row.get("paper_label", ""),
            row.get("format", ""),
            row.get("file_name", ""),
            row.get("full_path", ""),
            row.get("size_kb", ""),
            row.get("duration_s", ""),
            row.get("status", ""),
            row.get("message", ""),
        ]
        lines.append(delimiter.join([_csv_cell(v, delimiter) for v in vals]))
    return u"\r\n".join(lines) + u"\r\n"


def save_report_csv(filepath, report_rows, delimiter=u";"):
    """Guarda el reporte de exportación en formato CSV con BOM UTF-8."""
    parent = os.path.dirname(filepath)
    if parent and not os.path.exists(parent):
        os.makedirs(parent)
    content = build_report_csv_content(report_rows, delimiter=delimiter)
    with codecs.open(filepath, "w", "utf-8-sig") as f:
        f.write(content)
    return filepath


def build_report_html_content(report_rows, summary_meta=None):
    """Genera un informe HTML autocontenido de auditoría de entrega."""
    meta = summary_meta or {}
    rows = report_rows or []
    total = len(rows)
    ok_count = sum(1 for r in rows if r.get("status") == "success")
    warn_count = sum(1 for r in rows if r.get("status") in ("warning", "skipped"))
    err_count = sum(1 for r in rows if r.get("status") == "error")
    doc_title = _escape_html(meta.get("doc_title") or "Modelo Revit")
    user_name = _escape_html(meta.get("user") or os.getenv("USERNAME") or "Usuario")
    generated_at = _escape_html(meta.get("generated_at") or datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    total_duration = _escape_html(meta.get("total_duration_s") or "-")

    tr_list = []
    for r in rows:
        status = r.get("status", "")
        badge_cls = "badge-ok" if status == "success" else ("badge-err" if status == "error" else "badge-warn")
        tr_list.append(
            u"<tr>"
            u"<td>{}</td>"
            u"<td>{}</td>"
            u"<td>{}</td>"
            u"<td>{}</td>"
            u"<td>{}</td>"
            u"<td>{}</td>"
            u"<td class='mono'>{}</td>"
            u"<td class='num'>{}</td>"
            u"<td class='num'>{}</td>"
            u"<td><span class='badge {}'>{}</span></td>"
            u"<td>{}</td>"
            u"</tr>".format(
                _escape_html(r.get("timestamp", "")),
                _escape_html(r.get("kind", "")),
                _escape_html(r.get("number", "")),
                _escape_html(r.get("element_name", "")),
                _escape_html(r.get("paper_label", "")),
                _escape_html(r.get("format", "")),
                _escape_html(r.get("full_path", "")),
                _escape_html(r.get("size_kb", "")),
                _escape_html(r.get("duration_s", "")),
                badge_cls,
                _escape_html(status.upper()),
                _escape_html(r.get("message", "")),
            )
        )

    html = u"""<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<title>PyExporter — Reporte de Exportación</title>
<style>
  body {{ font-family: "Segoe UI", sans-serif; background: #f1f5f9; color: #0f172a; margin: 0; padding: 24px; font-size: 13px; }}
  .container {{ max-width: 1400px; margin: 0 auto; background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 8px rgba(15,23,42,0.06); }}
  header {{ background: #0f172a; color: #fff; padding: 18px 24px; display: flex; justify-content: space-between; align-items: center; }}
  header h1 {{ margin: 0; font-size: 18px; }}
  header .sub {{ color: #94a3b8; font-size: 12px; margin-top: 4px; }}
  .kpis {{ display: flex; gap: 12px; padding: 16px 24px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; flex-wrap: wrap; }}
  .kpi {{ background: #fff; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 16px; min-width: 120px; }}
  .kpi .lbl {{ font-size: 11px; color: #64748b; text-transform: uppercase; }}
  .kpi .val {{ font-size: 20px; font-weight: 700; margin-top: 2px; }}
  .val-ok {{ color: #059669; }} .val-warn {{ color: #d97706; }} .val-err {{ color: #dc2626; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 12px; }}
  th {{ background: #f8fafc; text-align: left; padding: 10px 12px; border-bottom: 2px solid #cbd5e1; font-weight: 600; color: #334155; }}
  td {{ padding: 8px 12px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }}
  tr:hover td {{ background: #f8fafc; }}
  .mono {{ font-family: Consolas, monospace; font-size: 11px; word-break: break-all; }}
  .num {{ text-align: right; white-space: nowrap; }}
  .badge {{ display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 10.5px; font-weight: 700; }}
  .badge-ok {{ background: #d1fae5; color: #065f46; }}
  .badge-warn {{ background: #fef3c7; color: #92400e; }}
  .badge-err {{ background: #fee2e2; color: #991b1b; }}
</style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>PyExporter — Reporte de Exportación BIM</h1>
        <div class="sub">Modelo: {doc_title} &nbsp;|&nbsp; Usuario: {user_name} &nbsp;|&nbsp; Generado: {generated_at}</div>
      </div>
      <div class="sub">Duración total: {total_duration}s</div>
    </header>
    <section class="kpis">
      <div class="kpi"><div class="lbl">Total Archivos</div><div class="val">{total}</div></div>
      <div class="kpi"><div class="lbl">Completados</div><div class="val val-ok">{ok_count}</div></div>
      <div class="kpi"><div class="lbl">Omitidos / Aviso</div><div class="val val-warn">{warn_count}</div></div>
      <div class="kpi"><div class="lbl">Errores</div><div class="val val-err">{err_count}</div></div>
    </section>
    <div style="overflow-x:auto;">
      <table>
        <thead>
          <tr>
            <th>Fecha/Hora</th><th>Tipo</th><th>Número</th><th>Nombre</th><th>Tamaño</th>
            <th>Formato</th><th>Ruta Completa</th><th>KB</th><th>Seg</th><th>Estado</th><th>Detalle</th>
          </tr>
        </thead>
        <tbody>
          {rows_html}
        </tbody>
      </table>
    </div>
  </div>
</body>
</html>""".format(
        doc_title=doc_title,
        user_name=user_name,
        generated_at=generated_at,
        total_duration=total_duration,
        total=total,
        ok_count=ok_count,
        warn_count=warn_count,
        err_count=err_count,
        rows_html=u"\n          ".join(tr_list),
    )
    return html


def save_report_html(filepath, report_rows, summary_meta=None):
    """Guarda el reporte de exportación en formato HTML."""
    parent = os.path.dirname(filepath)
    if parent and not os.path.exists(parent):
        os.makedirs(parent)
    content = build_report_html_content(report_rows, summary_meta=summary_meta)
    with codecs.open(filepath, "w", "utf-8") as f:
        f.write(content)
    return filepath
