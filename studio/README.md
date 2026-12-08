# Panoptes 0.17.2

[Web uygulaması](https://panoptes.com.tr/) · [Windows sürümleri](https://github.com/nazmiefearmutcu/Panoptes/releases)

Crocodile Engine (`0.6.0`) üzerinde çalışan, Edge WebView2 tabanlı yerel Windows masaüstü finansal grafik, piyasa tarama, emir akışı, teknik alarm ve strateji geri test (backtest) uygulaması.

## Öne çıkan özellikler

- **Tam Geçmiş ve Hızlı Hisse CVD:** Hisse senetlerinde halka arz tarihine kadar paralel tam geçmiş yükleme (1970 öncesi endeksler dahil), gzip yanıt sıkıştırması ve tüm zaman dilimlerinde tam geçmiş hisse kümülatif delta (`CVD`) analizi.
- **Karma Çoklu Grafik, Toplu Kontrol ve Sürükle-Bırak:** Tek workspace'te kripto ve hisse/BIST paritelerini yan yana açma, sabit izleme listesinden sürükle-bırak ile sembol yerleştirme, toplu zaman dilimi/akış çubuğu ve yükseliş/düşüş yönlü yeşil-kırmızı grafik çerçeveleri.
- **18 Grafik Türü, Ortak Çizim Çubuğu ve Seans Kutucukları:** 18 farklı mum/çubuk/çizgi/fiyat bazlı grafik türü, sağ fiyat ekseninde tekerlekle dikey yakınlaştırma, sağ tık menüsü, tam renk özelleştirmesi, tek tıkla Uzun/Kısa pozisyon & yön duyarlı yüzdelik cetvel ve güncel/sonraki seans açılış-kapanış kutucukları.
- **Kategorili Sembol Arama ve Gerçek Masaüstü Uygulaması:** Anında klavye odaklı, hacme göre sıralı kategorili sembol seçici ve SVG sembol rozetleriyle Edge WebView2 üzerinde bağımsız Windows masaüstü deneyimi (`%LOCALAPPDATA%\Crocodile Studio`).

## Windows Masaüstü `.exe` ile Çalıştırma

GitHub Releases sayfasından `Panoptes-0.17.2-win64.exe` dosyasını indirip doğrudan çift tıklayabilirsiniz:

- Harici Python, Node.js veya kurulum gerektirmez (Windows yerleşik Microsoft Edge WebView2 çalışma zamanını kullanır).
- Durum, log (`studio.log`), alarm veritabanı (`alerts.sqlite3`), WebView2 profili ve kullanıcı verileri `%LOCALAPPDATA%\Crocodile Studio` altında saklanır.
- Desteklenen CLI bayrakları: `--headless` (yalnızca arka uç HTTP/WS sunucusu), `--port 8787`, `--state-dir <dizin>`, `--data-dir <dizin>`, `--debug`.

## Kaynaktan Çalıştırma ve Derleme

```powershell
# Bağımlılıkları kurun (repo kökünde)
uv sync --frozen --group dev

# Frontend paketini derleyin
cd studio
npm ci
npm run build
cd ..

# Masaüstü uygulamasını kaynaktan başlatın
uv run python -m studio.desktop

# Veya yalnızca backend sunucusunu headless çalıştırın
uv run python -m studio.server --port 8787
```

### Ortam Değişkenleri

- `CROCODILE_DATA_DIR`: Arşiv / DuckDB lake veri dizini
- `CROCODILE_ALPACA_KEY` / `CROCODILE_ALPACA_SECRET`: ABD hisse IEX/SIP WebSocket akışı için isteğe bağlı API anahtarları
- `STUDIO_OUTPUT_DIR`: `build_exe.py` çıktı dizini (varsayılan: `dist/studio`)
- `STUDIO_ORIGIN`: `data-coherence.mjs` için dış sunucu URL'si (belirtilmezse gömülü statik sunucu `studio/dist/` servis eder)
- `STUDIO_BROWSER`: Playwright E2E tarayıcı kanalı override'ı (`msedge`, `chrome` vb.)

### Test, Kalite Kapıları ve Paketleme Doğrulaması

```powershell
# Kilit dosyası ve backend kapıları (repo kökünde)
uv lock --check
uv run ruff check studio/
uv run ruff format --check studio/
uv run mypy studio/
uv run pytest studio/tests studio/tools/test_package_release.py --cov=studio --cov-report=term-missing:skip-covered --cov-fail-under=90 --timeout=30 -W default
uv run coverage report --include="studio/*.py" --omit="studio/tests/*,studio/tools/*" --fail-under=90

# Frontend tip, birim/SSR bileşen testleri, build ve Playwright E2E (studio/ içinde)
cd studio
npx tsc --noEmit
npx tsc -p tsconfig.test.json --noEmit
npm test
npm run build
npm run test:coherence
cd ..
```

### Standalone Windows `.exe` ve Deterministik Sürüm Paketi

```powershell
# Deterministik sürüm ZIP paketi + bütünlük/smoke testi:
uv run --no-dev python studio/tools/package_release.py --output "$env:TEMP\studio-release.zip"
uv run --no-dev python studio/tools/package_release.py --verify "$env:TEMP\studio-release.zip"
uv run --no-dev python studio/tools/smoke_release.py "$env:TEMP\studio-release.zip"

# Standalone Windows .exe derleme (PyInstaller + Pillow + pywebview kurulu ortamda):
uv run python studio/tools/build_exe.py
```

`.exe` çıktısı ve SHA-256 özeti `dist/studio/Panoptes-0.17.2-win64.exe` ve `dist/studio/SHA256SUMS.txt` yollarında üretilir (`--output-dir` veya `STUDIO_OUTPUT_DIR` ile değiştirilebilir).

## Atıflar ve Üçüncü Parti Lisanslar

Üçüncü parti telif hakkı bildirimleri ve lisans özetleri [`studio/NOTICE`](NOTICE) dosyasında ve uygulama içi **Ayarlar → Üçüncü parti lisanslar ve bildirimler (NOTICE)** panelinde yer alır; tam paket lisans metinleri sürüm arşivinde `studio/licenses/` altında toplanır.
