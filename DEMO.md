# Five-step listening demo

Start Song Studio with the local ACE-Step engine and a supported GPU, then use the same project for the first two songs. The offline demo can exercise the controls and exports with synthetic audio.

1. **Generate a local vocal song.** Create a project called *Blue Hour Sessions*. In **Create → Song**, enter “Warm late-night synth pop, soft drums, close sung lead vocal, 106 BPM,” set the duration to 30 seconds, and add the original lyrics below. Generate two takes. Open each from **Job queue**, listen, and use **History → Pick take**.
2. **Reuse its voice.** In **Personas**, save the preferred vocal take as *Blue Hour Voice*. If you have a compatible LoRA you trained on that voice, add its folder. The reference take can also be used on its own. In the same project choose the persona in **Create → Advanced** and generate a second song with different lyrics and accompaniment. Compare the isolated vocals at matched volume for tone, register, and phrasing.
3. **Repaint a chorus.** Open the first take, use **Timeline → Repaint section**, and set the start and end using the timeline. Select the tagged chorus in **Lyrics section** and change one original line. Open the child take from **Job queue** and A/B both takes before, inside, and after the edit.
4. **Listen to the stems.** Choose **Separate stems** and open the result. Solo each track in the timeline, then mute one and listen to the remaining mix. Use **Mixer → Vocals → WAV** to download the isolated vocal.
5. **Export.** Bring back the desired tracks, optionally adjust their levels and save the arrangement, then export WAV, MP3, and Project JSON. Play each audio export and open the JSON to check its take history and lyrics.

```text
[Verse]
The rain slipped off the windowsill
I watched the streetlights flicker still
A silver line across the road
Led to a place I didn't know

[Chorus]
Leave a little light for me
Where the dark gives way to dawn
Every quiet mile you see
Is a place to carry on
```
