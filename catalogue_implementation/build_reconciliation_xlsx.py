import csv
import os
import zipfile
from xml.sax.saxutils import escape

BASE = os.path.dirname(__file__)
SHEETS = [
    ('Source_Reconciliation', 'catalogue_source_reconciliation.csv'),
    ('Canonical_Materials', 'catalogue_canonical_materials.csv'),
    ('Duplicate_Review', 'catalogue_duplicate_review.csv'),
    ('Aliases', 'catalogue_aliases.csv'),
    ('Category_Subcategory_Audit', 'catalogue_category_subcategory_audit.csv'),
    ('Unresolved_Records', 'catalogue_unresolved_records.csv'),
    ('Source_To_Canonical_Map', 'catalogue_source_to_canonical_mapping.csv'),
]


def col_letter(n):
    s = ''
    while n:
        n, rem = divmod(n - 1, 26)
        s = chr(65 + rem) + s
    return s


def cell(ref, val):
    v = '' if val is None else str(val)
    v = v.replace('\x00', '').replace('\r', '')
    if len(v) > 32767:
        v = v[:32767]
    return f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{escape(v)}</t></is></c>'


sheet_files = []
for idx, (name, fn) in enumerate(SHEETS, start=1):
    rows = []
    with open(os.path.join(BASE, fn), newline='', encoding='utf-8') as f:
        for row in csv.reader(f):
            rows.append(row)
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
    ]
    for rnum, row in enumerate(rows, start=1):
        cells = ''.join(cell(col_letter(cnum) + str(rnum), val) for cnum, val in enumerate(row, start=1))
        lines.append(f'<row r="{rnum}">{cells}</row>')
    lines.append('</sheetData></worksheet>')
    sheet_files.append((name, f'xl/worksheets/sheet{idx}.xml', ''.join(lines)))
    print('sheet', name, 'rows', len(rows))

out = os.path.join(BASE, 'Connect_and_Builds_Complete_Reconciliation.xlsx')
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('[Content_Types].xml', '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
''' + ''.join(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in range(1, len(sheet_files) + 1)) + '''
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>''')
    z.writestr('_rels/.rels', '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>''')
    z.writestr('xl/workbook.xml', '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>''' + ''.join(f'<sheet name="{escape(name)}" sheetId="{i}" r:id="rId{i}"/>' for i, (name, _, __) in enumerate(sheet_files, start=1)) + '''</sheets></workbook>''')
    rels = ''.join(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>' for i in range(1, len(sheet_files) + 1))
    rels += f'<Relationship Id="rId{len(sheet_files)+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    z.writestr('xl/_rels/workbook.xml.rels', '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">''' + rels + '''</Relationships>''')
    z.writestr('xl/styles.xml', '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11\"/><name val=\"Calibri\"/></font></fonts><fills count=\"2\"><fill><patternFill patternType=\"none\"/></fill><fill><patternFill patternType=\"gray125\"/></fill></fills><borders count=\"1\"><border/></borders><cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs><cellXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\"/></cellXfs></styleSheet>''')
    for name, path, xml in sheet_files:
        z.writestr(path, xml)
print('wrote', out, os.path.getsize(out))
