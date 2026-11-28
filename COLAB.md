# Test Song Studio in Google Colab

Use the matching `song-studio-colab-test.ipynb` and `song-studio-colab-source.zip` downloads. The notebook checks the archive checksum before extracting it. The notebook source is also available in [notebooks/colab-gpu-smoke.ipynb](notebooks/colab-gpu-smoke.ipynb).

1. Open the notebook in Colab and choose **Runtime → Change runtime type → GPU**. Use a T4 if offered.
2. Run cells **1–3**. Upload the ZIP when cell 1 asks for it. The first setup downloads approximately 14 GiB of ACE-Step checkpoints plus packages and the browser.
3. Run cells **4–5**. The notebook submits a 30-second song through the composer and verifies that ACE-Step ran on CUDA and produced two distinct, playable WAVs. Listen for intelligible singing of the words you supplied. If Chromium setup fails, clear **submit_through_browser** in cell 4 and use the app API to test the backend.
4. Optionally enable cell **6** to compare a repaint and a second song made with the first take as a vocal persona.
5. Record the listening result and select **download_results** in cell **7** to save the WAVs, MP3 previews, screenshot if available, and verification report. Use cell **8** and disconnect the runtime when finished.

The app listens on loopback inside Colab. All test interactions happen in the notebook. The archive includes the source and example assets, with model checkpoints downloaded during setup. Files stored in the Colab runtime can disappear on disconnect. See the [Colab runtime FAQ](https://research.google.com/colaboratory/faq.html) and [GPU runbook](RUNBOOK.md).
