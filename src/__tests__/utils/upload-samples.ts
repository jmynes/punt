/**
 * Small, real sample files for upload tests, one per type the upload routes
 * know about, plus a few files of other types for the rejection cases.
 *
 * The media samples were encoded once with ffmpeg (`-f lavfi -i color=...`,
 * one frame) and are embedded as base64, because the test environment has no
 * encoder for them. Everything else is built at run time: images with sharp,
 * Office Open XML with jszip, and the PDF, legacy Office and text samples by
 * hand.
 */

import { deflateSync } from 'node:zlib'
import JSZip from 'jszip'
import sharp from 'sharp'

const ENCODED_MEDIA = {
  /** MP4 (ISO base media, MPEG-4 video, one 16x16 frame), 843 bytes */
  MP4: [
    'AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAAHG1kYXQAAAGzABAHAAABthGBRhQbYLIHgwAA',
    'Awttb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAyAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAA',
    'AAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACWnRyYWsAAABcdGtoZAAA',
    'AAMAAAAAAAAAAAAAAAEAAAAAAAAAyAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAA',
    'AAAAAEAAAAAAEAAAABAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAMgAAAAAAAEAAAAAAdJtZGlhAAAAIG1k',
    'aGQAAAAAAAAAAAAAAAAAACgAAAAIAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFu',
    'ZGxlcgAAAAF9bWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAA',
    'AAABAAABPXN0YmwAAADZc3RzZAAAAAAAAAABAAAAyW1wNHYAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgA',
    'AABIAAAAAAAAAAEKTGF2YyBtcGVnNAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAABPZXNkcwAAAAADgICAPgAB',
    'AASAgIAwIBEAAAAAAw1AAAADIAWAgIAeAAABsAEAAAG1iRMAAAEAAAABIADEjYgALQCEAhRjBoCAgAECAAAAEHBh',
    'c3AAAAABAAAAAQAAABRidHJ0AAAAAAADDUAAAAMgAAAAGHN0dHMAAAAAAAAAAQAAAAEAAAgAAAAAHHN0c2MAAAAA',
    'AAAAAQAAAAEAAAABAAAAAQAAABRzdHN6AAAAAAAAABQAAAABAAAAFHN0Y28AAAAAAAAAAQAAACwAAAA9dWR0YQAA',
    'ADVtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAAhpbHN0',
  ],
  /** QuickTime movie (MPEG-4 video, one 16x16 frame), 798 bytes */
  MOV: [
    'AAAAFGZ0eXBxdCAgAAACAHF0ICAAAAAId2lkZQAAABxtZGF0AAABswAQBwAAAbYRgUYUG2CyB4MAAALmbW9vdgAA',
    'AGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAMgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAA',
    'AAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAnJ0cmFrAAAAXHRraGQAAAADAAAAAAAA',
    'AAAAAAABAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAA',
    'ABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAADIAAAAAAABAAAAAAHqbWRpYQAAACBtZGhkAAAAAAAA',
    'AAAAAAAAAAAoAAAACAB//wAAAAAALWhkbHIAAAAAbWhscnZpZGUAAAAAAAAAAAAAAAAMVmlkZW9IYW5kbGVyAAAB',
    'lW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACxoZGxyAAAAAGRobHJ1cmwgAAAAAAAAAAAAAAAAC0RhdGFIYW5k',
    'bGVyAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABKXN0YmwAAADFc3RzZAAAAAAAAAABAAAA',
    'tW1wNHYAAAAAAAAAAQAAAABGRk1QAAACAAAAAgAAEAAQAEgAAABIAAAAAAAAAAEKTGF2YyBtcGVnNAAAAAAAAAAA',
    'AAAAAAAAAAAAAAAAAAAY//8AAABPZXNkcwAAAAADgICAPgABAASAgIAwIBEAAAAAAw1AAAADIAWAgIAeAAABsAEA',
    'AAG1iRMAAAEAAAABIADEjYgALQCEAhRjBoCAgAECAAAAEHBhc3AAAAABAAAAAQAAABhzdHRzAAAAAAAAAAEAAAAB',
    'AAAIAAAAABxzdHNjAAAAAAAAAAEAAAABAAAAAQAAAAEAAAAUc3RzegAAAAAAAAAUAAAAAQAAABRzdGNvAAAAAAAA',
    'AAEAAAAk',
  ],
  /** MP4 with the Apple "M4V " brand, 823 bytes */
  M4V: [
    'AAAAHGZ0eXBNNFYgAAACAE00ViBpc29taXNvMgAAAAhmcmVlAAAAHG1kYXQAAAGzABAHAAABthGBRhQbYLIHgwAA',
    'Avdtb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAyAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAA',
    'AAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACRnRyYWsAAABcdGtoZAAA',
    'AAMAAAAAAAAAAAAAAAEAAAAAAAAAyAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAA',
    'AAAAAEAAAAAAEAAAABAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAMgAAAAAAAEAAAAAAb5tZGlhAAAAIG1k',
    'aGQAAAAAAAAAAAAAAAAAACgAAAAIAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFu',
    'ZGxlcgAAAAFpbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAA',
    'AAABAAABKXN0YmwAAADFc3RzZAAAAAAAAAABAAAAtW1wNHYAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgA',
    'AABIAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAABPZXNkcwAAAAADgICAPgAB',
    'AASAgIAwIBEAAAAAAw1AAAADIAWAgIAeAAABsAEAAAG1iRMAAAEAAAABIADEjYgALQCEAhRjBoCAgAECAAAAEHBh',
    'c3AAAAABAAAAAQAAABhzdHRzAAAAAAAAAAEAAAABAAAIAAAAABxzdHNjAAAAAAAAAAEAAAABAAAAAQAAAAEAAAAU',
    'c3RzegAAAAAAAAAUAAAAAQAAABRzdGNvAAAAAAAAAAEAAAAsAAAAPXVkdGEAAAA1bWV0YQAAAAAAAAAhaGRscgAA',
    'AAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdA==',
  ],
  /** WebM (VP8, one 16x16 frame), 501 bytes */
  WEBM: [
    'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAHFEU2bdLpNu4tTq4QVSalmU6yB',
    'oU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggETTbuMU6uEHFO7a1OsggGv7AEAAAAAAABZAAAAAAAAAAAAAAAA',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    'AAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiEBpAAAAAAAAFlSua8iuAQAAAAAAAD/XgQFz',
    'xYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgkLCBELqBEJqBAlWwhFW5gQESVMNn0HNz',
    'zWPAi2PFiAAAAAAAAAABZ8iYRaOHRU5DT0RFUkSHi0xhdmMgbGlidnB4Z8ihRaOIRFVSQVRJT05Eh5MwMDowMDow',
    'MC4yMDAwMDAwMDAAH0O2dcLngQCjvYEAAIDwAgCdASoQABAAAEcIhYWIhYSIAgICdaoD+AP6Ag1NGAD+/W7z/+OZ',
    'NzDE/45t//FhPA4oyP/xUQAcU7trkbuPs4EAt4r3gQHxggFo8IED',
  ],
  /** Matroska (VP8), the container WebM is a subset of, 550 bytes */
  MKV: [
    'GkXfo6NChoEBQveBAULygQRC84EIQoKIbWF0cm9za2FCh4EEQoWBAhhTgGcBAAAAAAAB8hFNm3TAv4Rwe0wlTbuL',
    'U6uEFUmpZlOsgaFNu4tTq4QWVK5rU6yBzE27jFOrhBJUw2dTrIIBLk27jFOrhBxTu2tTrIIB1uwBAAAAAAAAUwAA',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    'AAAAAAAAAAAAAAAAAAAAFUmpZqa/hBsTTFoq17GDD0JATYCETGF2ZldBhExhdmZEiYhAaQAAAAAAABZUrmvdv4QM',
    '0KKDrgEAAAAAAABO14EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QL68IA4JCwgRC6gRCa',
    'gQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ9a/hCH+1ZJzc81jwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJE',
    'h4tMYXZjIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDAuMjAwMDAwMDAwAB9DtnXIv4RFp92B54EAo72B',
    'AACA8AIAnQEqEAAQAABHCIWFiIWEiAICAnWqA/gD+gINTRgA/v1u8//jmTcwxP+Obf/xYTwOKMj/8VEAHFO7a5e/',
    'hEJSwai7j7OBALeK94EB8YIBifCBCQ==',
  ],
  /** Ogg Theora video (one 32x32 frame), 3403 bytes */
  OGV: [
    'T2dnUwACAAAAAAAAAAAAAAAAAAAAANcmdGEBKoB0aGVvcmEDAgEAAgACAAAgAAAgAAAAAAAFAAAAAQAAAQAAAQAD',
    'DUAAwE9nZ1MAAAAAAAAAAAAAAAAAAAEAAABu//fMDi////////////////+QgXRoZW9yYQYAAABmZm1wZWcBAAAA',
    'FgAAAGVuY29kZXI9TGF2YyBsaWJ0aGVvcmGCdGhlb3Jhvs0o97nNaxi1qUlKEHOc5jGMUpSkIQgxjGIQhCEIQAAA',
    'AAAAAAAAABFtrlNnksj8VhL8eDlbbOYq9WirVCgTKSRaEP55OZuNZlMJeLJVKZOJJIIZCHw8HY4Go0GAvFYqFAkE',
    'YiEIfDwcDIYCwUCIOBUW2uU2eSyPxWEvx4OVts5ir1aKtUKBMpJFoQ/nk5m41mUwl4slUpk4kkghkIfDwdjgajQY',
    'C8VioUCQRiIQh8PBwMhgLBQIg4FAsPDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw8PDw',
    '8PDw8PDw8PDw8PDw8PDw8PDw8PDwwMDxIUFBUNDQ4REhUVFA4ODxIUFRUVDhARExQVFRUQERQVFRUVFRITFBUVFR',
    'UVFBUVFRUVFRUVFRUVFRUVFRAMCxAUGRscDQ0OEhUcHBsODRAUGRwcHA4QExYbHR0cERMZHBweHh0UGBscHR4eHR',
    'scHR0eHh4eHR0dHR4eHh0QCwoQGCgzPQwMDhMaOjw3Dg0QGCg5RTgOERYdM1dQPhIWJTpEbWdNGCM3QFFocVwxQE',
    '5XZ3l4ZUhcX2JwZGdjExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTEx',
    'MTExMTExMTExMTExISFRkaGhoaEhQWGhoaGhoVFhkaGhoaGhkaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGh',
    'oaGhoaGhoaGhoREhYfJCQkJBIUGCIkJCQkFhghJCQkJCQfIiQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJC',
    'QkJCQkJCQkERIYL2NjY2MSFRpCY2NjYxgaOGNjY2NjL0JjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2',
    'NjY2NjYxUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFR',
    'UVFRUSEhIVFxgZGxISFRcYGRscEhUXGBkbHB0VFxgZGxwdHRcYGRscHR0dGBkbHB0dHR4ZGxwdHR0eHhscHR0dHh',
    '4eERERFBcaHCARERQXGhwgIhEUFxocICIlFBcaHCAiJSUXGhwgIiUlJRocICIlJSUpHCAiJSUlKSogIiUlJSkqKh',
    'AQEBQYHCAoEBAUGBwgKDAQFBgcICgwQBQYHCAoMEBAGBwgKDBAQEAcICgwQEBAYCAoMEBAQGCAKDBAQEBggIAHxe',
    'XHR9XtzsPy+usBpmJ3yFG8HVE3tyzEW6jjfAfuUSRL3BsZL61VI0zK7F2IQJyMHtHUyXzmG1qw2MqlK8+3cPyTuI',
    'aZldi7EEL5FHhqtQbGS8fnLuYldHtHknCfdVSEGK5qn3VUiuxoIzlNKD2jzruSHAytZjb5w/ivC8EvO3/Ccdph7R',
    '51JExgLq1mZTUGu+GS0hR/aBehTxscy7I0DuUHtHnXKbbXewVwUqjAi+JP+LRaxyD7hEO5tf7iFpGwzFlaA3Tkrk',
    'UPdvOpL1VJUI8zhOlazYLjeKEV2BpIHJ4oe7dd//ZMby2CkHs8C06zuOLFZjD4DKjkaNRNLJtf/UpbnZHFh8HycE',
    '0sm0eC3gM+roFlYEWmPJlf/UpbkJrR687AbURf8D2Pl9CbmE7PpbYK1wJpZNdMUB5k7vVUiAJNfr3L1OJpdqDc6z',
    'YRLUNwsrDT/FHkd+cKqSlAXRnWTEo1+FlYvJyaXaR524cxCHce5sH+ltRSgIrnDF61lFlY8kX9t3ITbUfZiMw6E/',
    '+mS2GopQI4RZWbrz7UnmftqERLmw6Fpk904LmPiRz3UVUiysXyh974Daif/XpnhGIpBlwxTc2i4703hgC+tZqIDq',
    'Hht8uqFOK1uecnaI9JVE0kf5pkYT5hfOrsCH86dxbYrn0ApqaWhw5RhNK9ok81yMN8wauYb2k5XYxuAj2/cHcQJn',
    'tEsnnVSnMyfQLWG4Dzs2Cib2WSJrDe3nK8VmYOXUemS4/4+KqVrCAPr2MBPk3GvaLpzCLK1zAeErYom9kj0LWb/h',
    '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',
  ],
  /** Ogg Vorbis audio (no video stream), 3638 bytes */
  OGG_AUDIO: [
    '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',
    'WwU0gFEC0AE=',
  ],
  /** Animated PNG (two 8x8 frames), 220 bytes */
  APNG: [
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAAC',
    'AAAAAPONk3AAAAAaZmNUTAAAAAAAAAAIAAAACAAAAAAAAAAAAAEABQAA+RL9XwAAABJJREFUeJxj+MvAgBVhFx20',
    'EgD2cD9BthpBTQAAABpmY1RMAAAAAQAAAAEAAAABAAAAAAAAAAAAAQAFAADKUJ05AAAAEGZkQVQAAAACeJxj+MvA',
    'AAAC+wD+bnPMNAAAAABJRU5ErkJggg==',
  ],
} as const

function decode(name: keyof typeof ENCODED_MEDIA): Buffer {
  return Buffer.from(ENCODED_MEDIA[name].join(''), 'base64')
}

function rasterImage() {
  return sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 120, b: 200 } },
  })
}

/** A one-page PDF with a correct cross-reference table. */
function buildPdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((object, index) => {
    offsets.push(body.length)
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xrefOffset = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const PACKAGE_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE_RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function contentTypes(partName: string, contentType: string, extra = ''): string {
  return (
    `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    `<Override PartName="${partName}" ContentType="${contentType}"/>${extra}</Types>`
  )
}

function rootRels(target: string): string {
  return (
    `${XML_HEADER}<Relationships xmlns="${PACKAGE_RELS}">` +
    `<Relationship Id="rId1" Type="${OFFICE_RELS}/officeDocument" Target="${target}"/>` +
    '</Relationships>'
  )
}

/** A Word document (Office Open XML) with one paragraph. */
async function buildDocx(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    contentTypes(
      '/word/document.xml',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
    ),
  )
  zip.file('_rels/.rels', rootRels('word/document.xml'))
  zip.file(
    'word/document.xml',
    `${XML_HEADER}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      '<w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>',
  )
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

/** An Excel workbook (Office Open XML) with one sheet and one cell. */
async function buildXlsx(): Promise<Buffer> {
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    contentTypes(
      '/xl/workbook.xml',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    ),
  )
  zip.file('_rels/.rels', rootRels('xl/workbook.xml'))
  zip.file(
    'xl/workbook.xml',
    `${XML_HEADER}<workbook xmlns="${main}" xmlns:r="${OFFICE_RELS}">` +
      '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `${XML_HEADER}<Relationships xmlns="${PACKAGE_RELS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_RELS}/worksheet" Target="worksheets/sheet1.xml"/>` +
      '</Relationships>',
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    `${XML_HEADER}<worksheet xmlns="${main}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`,
  )
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

/**
 * A legacy Office file: an OLE compound file (the container of .doc and .xls)
 * holding one stream with the given name. The container is well formed; the
 * stream is 4096 zero bytes, so this is not a document Word or Excel would
 * open. Upload checks only look at the container.
 */
function buildCompoundFile(streamName: 'WordDocument' | 'Workbook'): Buffer {
  const SECTOR = 512
  const FREE = 0xffffffff
  const END_OF_CHAIN = 0xfffffffe
  const FAT_SECTOR = 0xfffffffd
  const STREAM_SECTORS = 8 // 4096 bytes: the smallest stream kept outside the mini stream

  const header = Buffer.alloc(SECTOR)
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0)
  header.writeUInt16LE(0x003e, 24) // minor version
  header.writeUInt16LE(0x0003, 26) // major version 3
  header.writeUInt16LE(0xfffe, 28) // little endian
  header.writeUInt16LE(9, 30) // sector size 2^9
  header.writeUInt16LE(6, 32) // mini sector size 2^6
  header.writeUInt32LE(1, 44) // number of FAT sectors
  header.writeUInt32LE(1, 48) // first directory sector
  header.writeUInt32LE(4096, 56) // mini stream cutoff
  header.writeUInt32LE(END_OF_CHAIN, 60) // no mini FAT
  header.writeUInt32LE(END_OF_CHAIN, 68) // no DIFAT sectors
  header.writeUInt32LE(0, 76) // DIFAT[0]: the FAT is sector 0
  for (let offset = 80; offset < SECTOR; offset += 4) header.writeUInt32LE(FREE, offset)

  // Sector 0: FAT. Sector 1: directory. Sectors 2..9: the stream.
  const fat = Buffer.alloc(SECTOR)
  for (let offset = 0; offset < SECTOR; offset += 4) fat.writeUInt32LE(FREE, offset)
  fat.writeUInt32LE(FAT_SECTOR, 0)
  fat.writeUInt32LE(END_OF_CHAIN, 4)
  for (let index = 0; index < STREAM_SECTORS; index++) {
    const sector = 2 + index
    fat.writeUInt32LE(index === STREAM_SECTORS - 1 ? END_OF_CHAIN : sector + 1, sector * 4)
  }

  const directoryEntry = (
    name: string,
    type: number,
    child: number,
    start: number,
    size: number,
  ) => {
    const entry = Buffer.alloc(128)
    entry.write(name, 0, 'utf16le')
    entry.writeUInt16LE((name.length + 1) * 2, 64)
    entry.writeUInt8(type, 66)
    entry.writeUInt8(1, 67) // black
    entry.writeUInt32LE(FREE, 68) // no left sibling
    entry.writeUInt32LE(FREE, 72) // no right sibling
    entry.writeUInt32LE(child, 76)
    entry.writeUInt32LE(start, 116)
    entry.writeUInt32LE(size, 120)
    return entry
  }
  const unused = () => {
    const entry = Buffer.alloc(128)
    for (const offset of [68, 72, 76]) entry.writeUInt32LE(FREE, offset)
    return entry
  }
  const directory = Buffer.concat([
    directoryEntry('Root Entry', 5, 1, END_OF_CHAIN, 0),
    directoryEntry(streamName, 2, FREE, 2, STREAM_SECTORS * SECTOR),
    unused(),
    unused(),
  ])

  return Buffer.concat([header, fat, directory, Buffer.alloc(STREAM_SECTORS * SECTOR)])
}

export const SVG_DOCUMENT =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#ff0000"/></svg>'

export const HTML_DOCUMENT =
  '<!DOCTYPE html><html><head><title>Page</title></head><body><p>Hello</p></body></html>'

/** One valid sample per upload type that is allowed by default. */
export interface UploadSample {
  /** Short name used in test titles */
  name: string
  /** The MIME type a browser declares for this file */
  type: string
  /** The extension the upload route stores this type under */
  extension: string
  build: () => Buffer | Promise<Buffer>
}

export const UPLOAD_SAMPLES: UploadSample[] = [
  {
    name: 'JPEG',
    type: 'image/jpeg',
    extension: 'jpg',
    build: () => rasterImage().jpeg().toBuffer(),
  },
  { name: 'PNG', type: 'image/png', extension: 'png', build: () => rasterImage().png().toBuffer() },
  { name: 'GIF', type: 'image/gif', extension: 'gif', build: () => rasterImage().gif().toBuffer() },
  {
    name: 'WebP',
    type: 'image/webp',
    extension: 'webp',
    build: () => rasterImage().webp().toBuffer(),
  },
  { name: 'MP4', type: 'video/mp4', extension: 'mp4', build: () => decode('MP4') },
  { name: 'WebM', type: 'video/webm', extension: 'webm', build: () => decode('WEBM') },
  { name: 'Ogg video', type: 'video/ogg', extension: 'ogg', build: () => decode('OGV') },
  { name: 'QuickTime', type: 'video/quicktime', extension: 'mov', build: () => decode('MOV') },
  { name: 'PDF', type: 'application/pdf', extension: 'pdf', build: buildPdf },
  {
    name: 'Word (.doc)',
    type: 'application/msword',
    extension: 'doc',
    build: () => buildCompoundFile('WordDocument'),
  },
  {
    name: 'Word (.docx)',
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extension: 'docx',
    build: buildDocx,
  },
  {
    name: 'Excel (.xls)',
    type: 'application/vnd.ms-excel',
    extension: 'xls',
    build: () => buildCompoundFile('Workbook'),
  },
  {
    name: 'Excel (.xlsx)',
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: 'xlsx',
    build: buildXlsx,
  },
  {
    name: 'TXT',
    type: 'text/plain',
    extension: 'txt',
    build: () => Buffer.from('Meeting notes\n\n- first point\n- second point\n'),
  },
  {
    name: 'CSV',
    type: 'text/csv',
    extension: 'csv',
    build: () => Buffer.from('name,amount\nAda,3\nGrace,5\n'),
  },
]

/** Valid files of types that are not allowed by default, for rejection cases. */
export const OTHER_SAMPLES = {
  /** Animated PNG: still a PNG file */
  apng: () => decode('APNG'),
  /** MP4 container with the Apple "M4V " brand */
  m4v: () => decode('M4V'),
  /** Matroska: not WebM, although both are EBML */
  mkv: () => decode('MKV'),
  /** Ogg with only an audio stream */
  oggAudio: () => decode('OGG_AUDIO'),
  tiff: () => rasterImage().tiff().toBuffer(),
  zip: async () => {
    const zip = new JSZip()
    zip.file('notes.txt', 'hello')
    return zip.generateAsync({ type: 'nodebuffer' })
  },
}

/**
 * Real (minimal) files of formats that are never allowed, each identified by
 * a two- or three-byte signature that ordinary text can also begin with.
 */
export const BINARY_SAMPLES = {
  /** 1x1 24-bit BMP: "BM", file header, BITMAPINFOHEADER, one pixel */
  bmp: () => {
    const file = Buffer.alloc(58)
    file.write('BM', 0, 'latin1')
    file.writeUInt32LE(58, 2) // file size
    file.writeUInt32LE(54, 10) // offset of the pixel data
    file.writeUInt32LE(40, 14) // DIB header size
    file.writeInt32LE(1, 18) // width
    file.writeInt32LE(1, 22) // height
    file.writeUInt16LE(1, 26) // planes
    file.writeUInt16LE(24, 28) // bits per pixel
    file.writeUInt32LE(4, 34) // image size (one padded row)
    file.set([0x00, 0x00, 0xff, 0x00], 54)
    return file
  },
  /** DOS/PE executable: the "MZ" header as linkers write it */
  exe: () => {
    const header = Buffer.alloc(128)
    header.set([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff, 0xff])
    header.writeUInt32LE(0x80, 0x3c) // offset of the PE header
    return Buffer.concat([header, Buffer.from('PE\0\0', 'latin1'), Buffer.alloc(64)])
  },
  /** MP3: an ID3v2.3 tag (with a title frame) followed by an MPEG frame header */
  mp3: () => {
    const title = Buffer.concat([Buffer.from([0x00]), Buffer.from('Song', 'latin1')])
    const frame = Buffer.concat([
      Buffer.from('TIT2', 'latin1'),
      Buffer.from([0x00, 0x00, 0x00, title.length, 0x00, 0x00]),
      title,
    ])
    const tag = Buffer.concat([
      Buffer.from('ID3', 'latin1'),
      Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, frame.length]),
      frame,
    ])
    return Buffer.concat([tag, Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(64)])
  },
  /** Compressed Flash: "CWS", version, uncompressed length, zlib stream */
  swf: () => {
    const body = deflateSync(Buffer.alloc(256, 0x5a))
    const header = Buffer.from([0x43, 0x57, 0x53, 0x0a, 0x08, 0x01, 0x00, 0x00])
    return Buffer.concat([header, body])
  },
  /** PostScript: a text format, but a program, identified by its "%!PS" header */
  postScript: () =>
    Buffer.from('%!PS-Adobe-3.0\n%%BoundingBox: 0 0 100 100\n/Helvetica findfont\nshowpage\n'),
}
