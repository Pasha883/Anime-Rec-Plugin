<p align="center">
  <a href="https://chromewebstore.google.com/detail/kkhankeacfldhbegodaofpibkngebjne">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/night.png">
      <img src=".github/assets/day.png" width="100%" alt="AKANE · Расширение для AnimeLib, MangaLib и RanobeLib">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/kkhankeacfldhbegodaofpibkngebjne"><strong>Установить из Chrome Web Store</strong></a> &nbsp;·&nbsp;
  <a href="https://pasha883.online/akane"><strong>Демо</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/Pasha883/Anime-Rec-Server"><strong>Сервер</strong></a> &nbsp;·&nbsp;
  <a href="https://www.alphaxiv.org/abs/2612.akane-franchise-aware-sequential-recommendation"><strong>Статья</strong></a>
</p>

**Akane** добавляет на главную страницу блок с персональными рекомендациями. Прочитали мангу на MangaLib? Когда откроете AnimeLib, подборка аниме учтёт и эту часть вашей библиотеки.

## Одна библиотека на трёх сайтах

| AnimeLib | MangaLib | RanobeLib |
| :---: | :---: | :---: |
| [![Подборка аниме](.github/assets/anime.png)](.github/assets/anime.png) | [![Подборка манги и ваншотов](.github/assets/manga.png)](.github/assets/manga.png) | [![Ранобэ с пометками издания и франшизы](.github/assets/ranobe.png)](.github/assets/ranobe.png) |
| Аниме | Манга и ваншоты | Ранобэ |

1. [Установите расширение](https://chromewebstore.google.com/detail/kkhankeacfldhbegodaofpibkngebjne) и войдите в аккаунт на одном из трёх сайтов.
2. Откройте главную страницу и найдите блок **«Рекомендации от Akane»**. Для первой подборки в библиотеке должны быть произведения помимо планов.
3. Переключите вкладку над карточками. Один и тот же список прочитанного и просмотренного даст три разных подборки.

## Что хочется сегодня?

**Для вас.** Хочется чего-то в своём вкусе. Akane убирает произведения, которые напрямую связаны с вашей историей, в том числе многие сиквелы и экранизации.

**С франшизами.** Хочется вернуться в знакомый мир. В подборку могут попасть продолжения, первоисточники и адаптации. Часть мест остаётся для новых историй.

**Редкие находки.** Хочется начать с чистого листа. Akane исключает знакомые франшизы целиком и снижает оценки самых популярных произведений.

<details>
<summary><strong>Как настроить подборку под себя</strong></summary>

Нажмите на шестерёнку в блоке или на значок расширения. Можно выбрать от 8 до 28 карточек, задать интервал обновления, скрыть анонсы и проморолики, включить перемешивание. Кнопка «Обновить сейчас» пересобирает подборку.

<p align="center"><img src=".github/assets/settings.png" width="82%" alt="Настройки карточек, фильтров и обновления"></p>

</details>

## Локальный запуск

В [`extension/`](extension/) лежат исходники версии **0.12.9** для Chromium с Manifest V3. Упаковывать их или устанавливать npm-зависимости не нужно.

> [!NOTE]
> Сборка из этого репозитория обращается к серверу на вашем компьютере. Для неё понадобится [сервер AKANE](https://github.com/Pasha883/Anime-Rec-Server#локальный-запуск) с совместимой моделью и каталогом. Если их нет, воспользуйтесь [демо](https://pasha883.online/akane) или [расширением из магазина](https://chromewebstore.google.com/detail/kkhankeacfldhbegodaofpibkngebjne).

1. Запустите сервер и проверьте, что [`/health`](http://127.0.0.1:8002/health) возвращает `"status": "ok"`.
2. Скачайте репозиторий. Откройте `chrome://extensions/` или `edge://extensions/` и включите режим разработчика.
3. Нажмите «Загрузить распакованное расширение» и выберите папку **`extension`**, в которой лежит `manifest.json`. Если уже установлена версия из магазина, отключите её на время проверки.
4. Обновите главную страницу сайта. Для проверки скриптов без браузера запустите `node --test tests/extension.test.cjs` из корня репозитория на Node.js 20+.

## Что происходит с данными

В локальной версии расширение читает папки библиотеки через API сайтов с вашей текущей авторизацией. Оно формирует историю длиной до 200 произведений и передаёт серверу на `127.0.0.1` их идентификаторы AniList или названия, форматы и параметры подбора. Токен сайта в запрос рекомендаций не входит.

Настройки, кеш библиотеки и найденные карточки хранятся в `chrome.storage.local`. При смене режима расширение может повторно использовать эту информацию. На сервере меняются правила отбора и порядок кандидатов. Почему это влияет на поиск новых историй, я разобрал в [статье об AKANE](https://www.alphaxiv.org/abs/2612.akane-franchise-aware-sequential-recommendation).

## Где что лежит

| Задача | Файл |
| --- | --- |
| Посмотреть разрешения и список сайтов | [manifest.json](extension/manifest.json) |
| Собрать библиотеку и отрисовать карточки | [content.js](extension/content.js) |
| Отправить запрос к локальному серверу | [background.js](extension/background.js) |
| Настроить фильтры, обновление и кеш | [settings.js](extension/settings.js) |

Папки [dev](dev/), [release](release/) и [Releases](Releases/) относятся к предыдущей версии расширения для AnimeLib. Для Akane используйте [extension](extension/).

[Лицензия на код Apache 2.0](LICENSE)
