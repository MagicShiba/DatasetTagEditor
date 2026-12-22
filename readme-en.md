# Dataset Tag Editor
[**中文说明**](readme.md)  
This is a tagging tool for editing image generation model training datasets.  
Built with [Neutralinojs](https://neutralino.js.org/), this project is a recreation and enhanced version of [Dataset Tag Editor](https://github.com/toshiaki1729/dataset-tag-editor-standalone).  
![alt text](other/doc_img/sc-main.png)

## Purpose
I recreated and extended the project for my own actual needs: I had been using the original tool for a long time out of habit, but the original project is no longer maintained, and I ran into many underlying limitations while trying to customize it for myself. After putting up with it for a long time, I decided to rebuild it and add the features I needed.

## Features & Highlights
- **Feature Compatibility**: Basic operations and most features are consistent with the original project
- **LLM Auto-tagging**: Supports calling local or online LLMs for automatic tagging
- **Progress Management**: View auto-tagging progress; add or remove images to be tagged
- **Custom LLM Functions**: Flexibly configure LLMs for translation, tagging, or other purposes
- **Input Assistance**: Provides auto text completion while typing
- **JSON Support**: Auto expand and compress JSON; manually adjust bounding boxes
- **Keyword Highlighting**: Customizable keyword highlight display
- **Mode Switching**: Supports editing in text or tag form
- **Translation Popup**: Supports calling LLMs for translation; the floating window can be dragged and pinned
- **File Processing**: Supports batch auto-renaming and deletion of files
- **Image Processing**: Resizing, cropping, and format conversion
- **Lightweight**: The whole application is under 5 MB, runs on the system WebView, and core features require no extra dependencies
- **Performance Optimization**: Smoother than the original project
- Others: automatic language switching, editing status indicators, separator settings, close confirmation, multiple image sorting options...

Advanced management features
- Similar / Duplicate Image Finder  
  Efficient and powerful finding and protection features
- Semantic Search  
  Implemented with EmbeddingGemma2; also usable for crop-resistant similar image search and text search

## Tutorial & Feature Guide
**Look for the numbers in the images**  
1 Load images from here; you can start with the example images (`example_image`)  
2 Click an image in the list to show its prompt on the right  
3 Click "Apply changes to selected images" to apply changes; note that this step does not write to disk yet  
4 Click "Save all changes" in the top-left corner to actually write to disk  
![alt text](other/doc_img/sc_main_en.png)  
5 **Auto-tagging**  
In the load settings, check "If no text file exists, use LLM reverse prompt to tag"
- 1 Tagging with a local model  
  Take **LM Studio** as an example: just load an image-capable model, and usually no extra configuration is needed.  
  Any model name will use the currently loaded model; you do not need to change the model.  
  For other backends, change the API address and model name in the LLM configuration screen.  
  You can create multiple configurations, set one as the default, or specify one directly in other features.
	
- 2 Tagging with an online model  
  Change the API address, API key, and model name in the LLM configuration screen.  
  DeepSeek is included as an example by default; just change the API key to use it.  
![alt text](other/doc_img/sc_llm_setting.png)  
In "General" → "LLM reverse prompt", you can change the system prompt used for tagging and adjust the style of the tagging output through the prompt.  
When using "Reverse prompt ZH", the LLM is asked to include a translation; you can switch to "Reverse prompt EN", which does not include translation.

## Advanced Usage
### Annotation Editing Helpers
**Auto-completion**  
Supports completion for English or Chinese input, sorted by match and count.  
**Keyword Highlighting**  
Customize keyword highlighting; right-click a rule row in the settings to define highlight rules.  
![alt text](other/doc_img/sc_atcl.png)

**Translation Popup**  
Select text and a "文A" icon appears; it opens a standalone window for Chinese-English translation without occupying the LLM output area.  
![alt text](other/doc_img/sc_fyfc.gif)

**Text / Tag Editing Modes**  
Text editing is used by default. Tag mode is suitable for older models that use keywords and makes quick editing easier.  
JSON auto-expands (some current models support rough percentage-based bounding boxes; this is not the ID4 model format—ID4 is too cumbersome, so I don't use it).  
![alt text](other/doc_img/sc_fyfcjn.gif)

Punctuation replacement  
Suitable for older image models that use keywords, making it easier to deal with switching between Chinese punctuation marks.  
You can also customize keyword replacement.

### Custom LLM Tools
The toolbar in the edit box area can hold custom LLM tools for assisted tagging. Add tools with custom prompts in the settings; some examples are provided by default.  
Right-click to manage tools (enable or hide); use the submenu to change the model used.  
![alt text](other/doc_img/sc_custom.png)  
Click the left side to enable a tool; once checked, it appears in the toolbar.  
In the submenu, use the dot to select the configuration to use; clicking the name on the right runs inference directly with that configuration.


You can customize different tools in the settings, for example rewriting an existing prompt based on the image, extracting text with OCR, and so on.  
You can configure whether images and text are sent to the LLM.  
![alt text](other/doc_img/sc_custom_tool.png)


Image reverse prompt: currently a re-tagging function is customized, i.e. image reverse prompting, the same as auto-tagging reverse prompting. Use it to re-tag when you are not satisfied with the result.

LLM translation: Chinese-English translation; unlike the floating window, it uses the LLM output position.

Bounding box (BBOX)  
The editor currently only uses simplified bounding box logic, which newer models naturally support to some extent.  
![alt text](other/doc_img/sc_bbox.gif)

Simplify text: used to shorten the prompt length.

Image scoring: used to let the LLM evaluate image quality, give reasons, some quality words, and a score.

### Image List
Right-click menu functions  
- Locate the actual image file
- Resolution adjustment
- Re-run reverse prompt — supports multi-select

|     |     |
| --- | --- |
|<img src="other/doc_img/sc_img_menu.png" />|<img src="other/doc_img/sc_img_menu_rev.png" />|

Multiple sorting modes are available.  
Switch between list mode and grid mode to view images with text.  
![alt text](other/doc_img/sc_img_px.png)

Image bucket crop preview  
Corresponds to the image bucket mode in OneTrainer; preview with a center crop how many pixels are cropped at a specific resolution.  
![alt text](other/doc_img/sc-cj.png)

### Other Tools
Bounding box canvas  
Used to generate JSON prompts.

Resolution adjustment  
Used to change resolution and crop images; customize common resolutions and save formats for quick adjustment.  
![alt text](other/doc_img/sc_imgsize.png)

File management  
Click the delete column on the right to mark files for deletion; they are only actually deleted when you finally click Apply.  
Manual or automatic renaming also takes effect only after the final Apply.  
![alt text](other/doc_img/sc_aurem.gif)

Similar / Duplicate Finder  
Uses hash algorithms to quickly determine whether images are identical or similar; directories can be marked as protected to avoid accidental deletion.  
However, hash-based algorithms are not crop-resistant: different cropped versions of the same image are treated as different. Small detail changes are ignored, so similar images are treated as the same.

Semantic vector mode can also be used for matching; it is crop-resistant, but building the cache is slower.

Semantic Search  
Implemented with EmbeddingGemma2; supports image-to-image search, text-to-image search, text-to-text search, clustering/classification, and more.  
It relies on the LM Studio environment on your system and does not download an extra runtime.

## Running & Building

### Direct Execution on Windows
Use the `dataset-tag-editor-win_x64.exe` included in the project to launch and use it directly.  
> **Platform Note:** I do not have devices on other platforms, so only Windows operation is guaranteed.

### Running or Building via Neutralinojs
This project is developed with [Neutralinojs](https://neutralino.js.org/). Make sure Node.js is installed.

```bash
# 1. Install the Neutralino CLI
npm i -g @neutralinojs/neu

# 2. Run the project
neu run

# 3. Build the release package
neu build
```
