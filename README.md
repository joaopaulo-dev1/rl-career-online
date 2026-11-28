# Modo Online para o RL Career Hub

Adiciona uma aba **Online** na barra do RL Career Hub (Início · Elenco · … · Configuração · **Online**) e um ícone de amigos no canto superior direito.

- **Sala online em cada PC**: ao abrir, o Hub já abre a sua sala. Os amigos entram nela pelo seu IP do Radmin VPN (ou da rede local). Não precisa de servidor separado, de janela aberta nem de senha: você escolhe um nick e pronto.
- **Amigos**: todo mundo que está na mesma sala é amigo. Dá para ver quem está online e o clube de cada um.
- **Meu clube**: o elenco vem de um save do modo carreira (os mesmos jogadores e notas, de 3 a 5). Você escolhe nome, sigla, cores, os 3 titulares e qual deles é **VOCÊ**. Não há mercado no online. As notas acompanham o save: se um jogador melhora na carreira, o Hub atualiza o clube online sozinho (ao conectar e antes de cada convite). O save é achado pelos jogadores (você e os titulares), não pelo nome do time, então o clube pode ter outro nome.
- **Scrims 3v3** contra amigos:
  - **Simulada**: a sala calcula o resultado pelos elencos, e os dois recebem o mesmo placar, os autores dos gols e o MVP.
  - **Ao vivo**: como no modo carreira offline, em **MD3, MD5 ou MD7** (quem convida escolhe). Ao aceitar o convite, o Hub abre o Rocket League e o BakkesMod sozinho nos dois PCs, mostra a tela de carregamento com os escudos, os jogadores de cada time e "esperando adversário", e os dois entram na mesma partida. Você joga com o seu jogador; os outros titulares dos dois clubes entram como **os bots do modo carreira**: cada jogador com o bot dele, na força que a nota dele dá, com a dificuldade e o sistema de bots do save de cada um. Os bots seguem os botões de tática do seu time (defensivo, ultra defensivo, ultra ataque…), e cada time tem **um timeout por série**, como no offline. O placar e o relógio são os do modo carreira. Na mesma rede (Radmin VPN, Hamachi, LAN) o convidado entra direto no PC do anfitrião; se não der, o tráfego passa pela sala online (túnel UDP ↔ WebSocket), com porta e senha aleatórias por convite. Nos dois casos não há port forwarding nem servidores da Epic. Na tela de carregamento, você e o adversário aparecem com o nick#tag. No fim, cada Hub envia sozinho os placares lidos do jogo, e a scrim fecha quando os dois batem.

O modo carreira não é alterado: o patch só acrescenta arquivos novos (`online/`) e muda o ponto de entrada para carregar o módulo online antes do app original. Para usar os mesmos bots do offline, o ponto de entrada acrescenta, na memória, uma linha ao fim do `main.js` do Hub que dá acesso às funções de bots dele; o arquivo em disco não muda. Os saves só são lidos, nunca gravados.

## Pastas

| Pasta | O que é |
|---|---|
| `server/` | O servidor da sala (Node, `ws`, dados num arquivo JSON; `league.js` é a Carreira Online). O Hub leva uma cópia em `client/online/lobby/` e roda ela sozinho; `server.js` também roda à parte, se alguém quiser uma sala fixa. |
| `client/` | O que cada jogador usa: `Aplicar-Online.bat`, `Remover-Online.bat`, `patch.js` e `online/` (com `RLCareerOnline.dll`). |
| `plugin/` | Código do plugin online do BakkesMod (`RLCareerOnline.cpp`) e `build.bat`, que gera `client/online/RLCareerOnline.dll` com o MSVC Build Tools e o SDK que o BakkesMod instala. |
| `test/` | Testes do servidor e da sala (`npm test` em `server/`). |

## 1. Instalar em cada PC (você e os amigos)

1. Instale o Radmin VPN. Um de vocês cria uma rede (**Rede → Criar rede**, com nome e senha) e os outros entram nela (**Rede → Entrar em uma rede**). Na mesma rede local (LAN) não precisa do Radmin.
2. Feche o RL Career Hub (inclusive na bandeja do sistema).
3. Extraia o zip (botão direito → **Extrair tudo**) e dê dois cliques em `Aplicar-Online.bat` dentro da pasta extraída. Ele acha o Hub em qualquer pasta de instalação e faz backup do original (`app.asar.original`) antes de aplicar. Se não achar, pede para arrastar o `RL Career Hub.exe` para a janela (botão direito no atalho do Hub → *Abrir local do arquivo*). Se o Hub estiver em `Arquivos de Programas` e aparecer erro de permissão, rode o .bat como administrador.
4. Abra o Hub e vá na aba **Online**. Escolha um nick (3 a 16 letras, números ou _).
5. Na primeira vez, o Windows pergunta se o **RL Career Hub** pode usar a rede. Permita (pelo menos em redes privadas; a rede do Radmin às vezes aparece como pública, então marque as duas). Se negar, os amigos não chegam na sua sala; dá para corrigir em *Firewall do Windows → Permitir um aplicativo*.

**Depois de cada atualização do RL Career Hub**, rode `Aplicar-Online.bat` de novo, porque a atualização substitui o app. Para voltar ao original, use `Remover-Online.bat`.

## 2. Sala: quem cria hospeda

- Ao abrir, o Hub abre a **sua sala** neste PC, na porta **27870**. Na aba **Online → Sala** (e no painel de amigos) aparece o seu IP, com o do Radmin (26.x.x.x) primeiro, e o botão **Copiar**.
- Para jogar com um amigo, um passa o IP e o outro digita em **Entrar na sala de um amigo**. Quem é dono da sala hospeda; se ele fechar o Hub, a sala fecha (e cada um continua com a própria).
- Na sala, todo mundo que entrou é amigo de todo mundo. Seu **clube vai junto**: o Hub guarda o clube neste PC e salva sozinho em qualquer sala onde você ainda não tem clube. Os amigos no elenco (seção 4) valem só dentro da sala onde foram convidados.
- **Voltar para a minha sala** sai da sala do amigo. As últimas salas ficam como botões, para entrar de novo com um clique.
- Seus dados de sala ficam em `%APPDATA%\rl-career-hub\online\room.json`. Seu acesso a cada sala é uma senha aleatória guardada neste PC; você não precisa saber nem digitar.
- Quem já tinha conta no servidor antigo: na primeira vez, o Hub traz sozinho o nick e o clube de lá.
- Se aparecer "A porta 27870 já está em uso neste PC", há outro Hub (ou outro programa) aberto usando a porta.

## 3. Scrim ao vivo

Não há nada para configurar: nem porta, nem plugin. Requisitos nos dois PCs: Rocket League instalado (Epic) e o BakkesMod que o Hub já usa no modo carreira. O Hub instala sozinho um plugin pequeno, o **RL Career Online** (`bakkesmod/plugins/rlcareeronline.dll`), e o carrega com o comando `plugin load` do BakkesMod; a lista de comandos permitidos do BakkesMod não é alterada. O plugin põe cada jogador no seu lado e prepara a partida, e conversa com o Hub só por dois arquivos em `bakkesmod/data/rlcareeronline/`.

1. Um amigo convida (**Ao vivo**, escolhendo MD3, MD5 ou MD7) e o outro aceita. Quem convidou é o anfitrião (time azul).
2. Os dois Hubs abrem o Rocket League e o BakkesMod, do mesmo jeito que no modo carreira. Com o jogo aberto, aparece no jogo (e no card da scrim, no Hub) a pergunta **"Deseja entrar na partida agora?"**:
   - **Sim**: segue direto para a tela de carregamento com "esperando adversário".
   - **Não** (para trocar o preset do carro antes): a pergunta some e fica um botão **Partida online** no canto da tela do jogo. Clicar nele abre um painel com **Entrar na partida** e **Recusar**; clicar de novo minimiza o painel, e de novo mostra. **Recusar** cancela a scrim e avisa o amigo.
   - O outro lado espera até 30 minutos pela resposta. Na Carreira Online não há pergunta: o jogo começa direto.
3. O Hub do convidado manda ao anfitrião os dados dos seus dois jogadores-bot (só valores: jogador, nota, forma e as configurações de bots do save dele). O anfitrião monta os quatro bots com o próprio Hub, do jeito do modo carreira. Nada que vem do outro PC é executado como comando.
4. O anfitrião abre uma partida em rede local (porta 7777). O plugin online tira os bots provisórios do jogo e desliga o preenchimento automático com bots do Rocket League; depois entram os quatro bots do modo carreira, cada um no time do seu clube: o elenco do anfitrião no **azul** e o do convidado no **laranja**, com uma vaga livre no laranja. Tudo isso acontece antes de o convidado entrar (uns 20 segundos).
5. O convidado entra direto pelo endereço do anfitrião na rede que os dois têm em comum (Radmin VPN, por exemplo). Se em 25 segundos não conseguir, entra pelo túnel da sala. O plugin põe o convidado no laranja, e só então o plugin do modo carreira passa a acompanhar a partida no PC dele. Quando a tela de carregamento do convidado some, o anfitrião reinicia o saque e o relógio (5:00, 0 a 0): os dois veem o 3, 2, 1 com todos os bots já em campo. Os botões de tática do convidado (os mesmos do modo carreira: `One`/`Two` e o direcional para cima/baixo, como estão no `binds.cfg` do BakkesMod) são lidos pelo plugin online, porque o plugin do modo carreira só os aceita numa partida que o próprio PC hospeda; a tática escolhida aparece num aviso na tela e chega aos bots dele no PC do anfitrião. No placar do jogo, cada um vê o próprio clube à esquerda, como no modo carreira.
6. **Mapas**: a série segue a rotação de mapas da RLCS do Hub (a mesma lista e a mesma ordem que o modo carreira usa numa série, com o Champions Field no jogo decisivo). O anfitrião abre cada jogo no mapa da vez, e o Hub mostra o nome do mapa no passo da partida. Vale também para os jogos da Carreira Online.
7. Cada jogo da série é aberto de novo, como no modo carreira. Um timeout pedido num jogo vale para o seguinte: a conversa com o time dá aos bots daquele time um bônus (ou um abalo), com as mesmas chances do offline.
8. No fim da série, os dois Hubs enviam os placares. Se não der, envie à mão na aba Online (numa série, as vitórias de cada time).

Se algo falhar, a scrim mostra o passo em que parou e o botão **Tentar de novo**. **Parar** encerra do seu lado e avisa o amigo.

## 4. Amigos no elenco

Em **Meu clube**, ao lado de **Reservas**, a aba **Amigos** lista seus amigos com o botão **Convidar pro elenco** (é outro convite, diferente do convite de scrim).

1. O amigo vê o convite em **Meu clube** ("Elenco de amigo") e aceita. Ele entra no seu elenco como **reserva**, com o jogador do clube online dele (nome, nota, país e título).
2. Clique em **Reserva** no card dele para torná-lo titular e tire um bot dos titulares: o bot vai para o banco. Salve o clube. Cabem até 2 amigos; cada um joga em um elenco só. Desfazer a amizade tira o amigo do elenco.
3. Numa scrim, o amigo titular vê a scrim no Hub dele. Na scrim ao vivo, o Hub dele abre o Rocket League e entra **direto** na partida do anfitrião, no time do seu clube; no lugar dele não entra bot. Para isso o PC dele precisa estar na mesma rede do anfitrião (Radmin VPN ou LAN): o túnel da sala leva só o convidado. Quem manda o placar e pede timeout são os donos dos clubes.

A sala guarda quem está em cada elenco; o Hub de um jogador não consegue pôr outra pessoa no elenco.

## 5. Contra bots (times da RLCS)

Na aba **Scrims**, a seção **Contra bots** lista os times da sua carreira (do save de onde veio o seu clube online), por região. Escolha o time e a série (partida única, MD3, MD5 ou MD7) e clique em **Jogar contra bots**.

Em **Time personalizado** você monta o time adversário: dá um nome, escolhe as duas cores e três jogadores quaisquer da carreira (Zen, yANXNZ…), de qualquer time ou sem time. Só o seu próprio jogador fica de fora.

- O seu time é o seu clube online: você e os titulares. Os amigos do elenco que estiverem entre os titulares jogam com você, cada um com o seu carro. Com dois amigos titulares são três humanos contra três bots.
- Os três jogadores do time escolhido entram como os bots do modo carreira na **dificuldade máxima** (Ultimate), cada um com a nota que tem na carreira, com o sistema de bots do seu save.
- **Overall dos bots**: antes de começar, quem cria a partida pode mudar o overall de cada bot (1 a 99), tanto num time da carreira quanto no personalizado. Vale só para essa partida online: o save da carreira não muda. **Voltar aos da carreira** desfaz. Os amigos titulares veem os overalls na partida, mas não mudam.
- A partida começa assim que é criada: o Hub abre o Rocket League no seu PC e no dos amigos titulares, que entram direto na sua partida (Radmin VPN ou LAN). Sem amigos titulares, você joga sozinho com os seus bots.
- No fim, o seu Hub manda o placar e a série fecha. Os amigos não mandam placar.

## 6. Carreira Online

Uma aba nova, **Carreira Online**, ao lado de **Online**: uma temporada de liga como no modo carreira, só que online. **A sala é só o servidor**: quem está na sala (a sua ou a de um amigo) pode jogar a Carreira Online, cada um com o **seu próprio clube**. Um clube tem uma pessoa só, e os bots completam os titulares. Entram também times de bots da RLCS da sua carreira.

**O clube é o time do seu save.** A Carreira Online joga com o time de um save do modo carreira (técnico ou jogador), não com o clube da aba Online. Na tela de inscrição, escolha o save em **Time do save**: VOCÊ e os titulares entram primeiro, depois o banco, até 5 jogadores, com o escudo, as cores, as notas e os títulos da carreira. Sem nenhum save, a aba pede para você criar uma carreira primeiro.

**Novo save.** Ao criar um save novo e escolher **Carreira de técnico** ou **Carreira de jogador**, aparece um aviso no canto esquerdo: **Carreira offline**. Quando o Hub termina de criar essa carreira, a aba **Carreira Online** abre sozinha, já com esse save escolhido, para você criar ou entrar na liga online.

1. **Criar** (uma pessoa): dê um nome, escolha as séries (os mesmos formatos da carreira: Rápido, Atual ou Autêntico), a região e quantos times de bots (os mais fortes da região na sua carreira), e o seu jogador: o da sua carreira ou um **jogador novo** (nome e país, começa com overall 60). A liga fica na sala e anda quando o Hub de quem hospeda está aberto.
2. **Inscrever**: quem está na sala inscreve o próprio clube (o time de um save dele), escolhendo também o próprio jogador. Dois clubes não podem ter o mesmo nome.
3. **Começar**: quem criou começa a temporada (pelo menos 3 clubes). Turno único, todo mundo contra todo mundo; os 4 primeiros vão para a semifinal (1º x 4º, 2º x 3º) e a final. Com menos de 4 clubes, os 2 primeiros fazem a final.
4. **Dias**: a temporada anda por dias, uma rodada por semana (dia 1, dia 8, dia 15…). O card **Avançar** mostra hoje e os próximos dias, com o escudo do adversário nos dias de jogo; clique nele para passar um dia. Dia sem jogo seu passa direto. Dia com jogo de gente só passa depois que o jogo for jogado ou simulado. Quem criou a liga pode avançar deixando os jogos de hoje para outra tentativa (só na fase de liga). Jogos entre dois times de bots são simulados quando o dia deles passa.
5. **Jogar ou simular**: em **Seus jogos agora**, aperte **Jogar**. Contra bots, o Rocket League abre na hora (como em Contra bots); contra o clube de outra pessoa, ela recebe o convite e aceita, como numa scrim ao vivo. Ou aperte **Simular**: contra um time de bots (sem pessoa no comando) simula na hora, pelas notas; contra o clube de outra pessoa, ela recebe o pedido e precisa aceitar (**Simular**), ou recusar (**Não, jogar**). O placar entra sozinho na tabela.
6. Os playoffs começam uma semana depois do último jogo da liga, e a final uma semana depois das semifinais.

**Classificação.** Clique no card **Classificação** para abrir a tabela maior (com os jogos vencidos e perdidos), os playoffs, as rodadas e os clubes.

**Separada do online padrão.** Os jogos da Carreira Online não aparecem nas Scrims da aba Online, nem contam nas vitórias, no "Últimas scrims" ou no aviso de convites dela: ficam só na aba Carreira Online. Um jogo da Carreira Online e uma scrim da aba Online não se bloqueiam na sala, e o jogo da liga usa sempre o elenco da liga, nunca o clube da aba Online.

**Editar elenco.** Embaixo de **Seus jogos**, o botão **Editar elenco** abre o elenco do seu clube **nesta Carreira Online** (uma cópia do time do save, feita na inscrição), no mesmo estilo da tela Elenco do modo carreira:
- **Escalação**: o campo com os três titulares e os reservas ao lado. Arraste um reserva para cima de um titular para trocar. Você sempre joga.
- **Lista do elenco**: mude o overall (1 a 99) de qualquer jogador, inclusive o seu, e troque titular e reserva na coluna Função.
- **Treino**: como o treino do modo carreira. São 5 sessões por semana; escolha quem treina em cada uma (o mesmo jogador pode ocupar mais de uma, e você também pode treinar o seu jogador) e aperte **Começar o treino**. Cada sessão dá uma fração de ponto, menor quanto melhor o jogador, e a barra mostra quanto falta para o próximo ponto. As sessões voltam 7 dias depois.

Cada mudança grava na hora. Os bots dos próximos jogos da liga usam esse elenco. Isso não muda o clube da aba Online nem o seu save do modo carreira; um jogo que já está rolando segue com o elenco de quando começou.

**Para jogar com um amigo**, os dois Hubs precisam desta versão (a sala de quem hospeda também).

A Carreira Online não mexe nos saves do modo carreira: os times e jogadores são só lidos. Nesta primeira versão há a temporada (liga, playoffs e campeão); mercado, finanças, majors e mundial ficam para depois.

## Títulos do modo carreira

O clube online leva o título de carreira de cada jogador (o que você escolheu para o seu jogador e o melhor título dos outros, como "RLCS 2026 World Champion"). O título aparece embaixo do nome no clube, no clube do amigo, na lista da scrim e na tela de carregamento, para os dois clubes. Dentro do jogo, cada Hub escreve o `titles.txt` do plugin do modo carreira com os títulos dos titulares dos dois clubes; os bots são encontrados pelo nome do jogador, e você, o adversário e os amigos pelo nome no Rocket League. O título acompanha o save, como as notas.

## Aba Online: Início

A aba **Online** abre agora no **Início**, uma tela só com o que se usa sempre, no estilo da tela inicial do Hub:
- **Jogar**: escolha **Contra um amigo** (clique no amigo, **Ao vivo** ou **Simulada**, a série, e **Convidar**), **Contra bots** (o time da carreira e a série, e **Jogar contra bots**) ou **Carreira Online**.
- **Meu clube**: o escudo, o nome e os três titulares; clique para editar.
- **Sala**: o seu IP em destaque com **Copiar IP**, e o campo para entrar na sala de um amigo.
- **Amigos**: quem está online, com **Scrim** (já prepara o convite para ele) e **Clube**.
- **Últimas scrims**: os resultados; clique para ver todas.
- Convites e partidas abertas aparecem no topo. Na primeira vez, um card **Comece aqui** mostra os 3 passos (clube, amigo, jogar).

As telas completas continuam nas abas **Meu clube**, **Scrims** (time de bots personalizado e overall dos bots) e **Sala**.

## Atualização automática (1.1.1)

Ao abrir, e a cada 3 horas, o Hub consulta a última release do repositório público
`joaopaulo-dev1/rl-career-online-releases`. Se a versão for mais nova que `version` em
`client/online/config.json`, ele baixa e extrai o zip em segundo plano (em `%APPDATA%\RL Career Hub\online\update`)
e confere que o pacote é mesmo dessa versão. Aí aparece o cartão "Atualização do Online".
**Reiniciar e atualizar** fecha o Hub; uma cópia escondida dele roda o `patch.js update` do pacote novo,
que espera o Hub fechar, aplica e abre o Hub de novo. Na abertura seguinte o Hub avisa se deu certo ou mostra o erro.
Sem internet ou sem release nova, nada aparece (`online/update.js`).
O Hub lê `version.json` pelo link de download da release (não pela API do GitHub, limitada a 60 consultas por hora por IP). Nunca reaproveite um número de versão: o GitHub guarda em cache os links da versão apagada.

Para publicar uma versão: aumente `version` em `client/online/config.json`, faça o commit e rode
`.\release.ps1 -Notes "o que mudou"`. Quem tem a 1.0 precisa instalar a 1.1.1 uma vez pelo `Aplicar-Online.bat`.
Quando o próprio RL Career Hub se atualiza, o Modo Online sai junto e precisa do `Aplicar-Online.bat` de novo.

## Correções (28/11)

- **"O plugin online do BakkesMod não carregou" e a partida fica no lobby**: o Hub mandava carregar o plugin logo depois de injetar o BakkesMod e esperava só 5 segundos. Agora ele repete o pedido e espera até uns 15 segundos. Se mesmo assim não carregar, a mensagem diz o motivo: o antivírus apagou o `rlcareeronline.dll` da pasta plugins do BakkesMod, falta o Visual C++ 2015-2022 (x64) (`vc_redist.x64.exe`, da Microsoft), o BakkesMod está desatualizado, ou a linha de erro do `bakkesmod.log`.
- **O mesmo erro nos PCs com o BakkesMod mais novo**: nele, o comando `plugin` não vem na lista de comandos liberados do RCON (`data\rcon_commands.cfg` do BakkesMod), e o pedido para carregar o plugin online era ignorado sem aviso. O Hub agora põe `plugin` nessa lista, como já faz com os comandos `rlcareer_*`, antes de carregar o plugin. Também corrigido: o Hub fechava com "WebSocket was closed before the connection was established" quando a sala recusava o login salvo.
## Correções (27/11)

- **"Os bots do elenco não entraram (RLBot)" com os bots em campo**: o script que põe os bots na partida esperava 20 s por um saque que não vem (a partida já está rolando) e, ao terminar, o Python abortava e o Hub tomava isso como falha, parando a scrim dos dois lados. Agora o script só manda os bots e sai, e o Hub confere os carros na partida em vez do código de saída do script. O convidado também passa a entrar uns 17 s mais cedo, porque o anfitrião não espera mais esses 20 s.
- **Tática do convidado**: o plugin online só aceitava os botões quando o BakkesMod dizia "jogo online", o que numa partida em rede local pode não valer. Agora ele usa o mesmo teste da partida que já usa para o resto e também lê os botões (teclado e controle) várias vezes por segundo, além do evento de tecla.

## Limitações conhecidas

- Ainda não testados no jogo de verdade (o código compila e os testes da sala passam): a janela do plugin com a pergunta e o botão **Partida online** (ImGui do BakkesMod, aberta com `openmenu`), a troca de mapa pelo `rlcareer_map` do plugin do modo carreira, e o fluxo completo com dois PCs.
- Para recompilar o plugin online, `plugin\build.bat` precisa do Build Tools do Visual Studio 2022 e do SDK do BakkesMod (com o `imgui_bm.zip`, que ele extrai sozinho).

- Testado neste PC como anfitrião: a partida fica pronta em uns 20 segundos, com o anfitrião no azul e os bots do modo carreira dos dois elencos, cada um no time do seu clube (azul: anfitrião e os dois bots dele; laranja: os dois bots do convidado e a vaga livre). Ainda precisam de um teste com dois PCs:
  - o plugin pondo o convidado no laranja e o saque (3, 2, 1) reiniciado quando a tela de carregamento dele some;
  - a entrada direta pelo Radmin VPN. O Firewall do Windows do anfitrião precisa permitir o Rocket League (a regra que o jogo cria na instalação basta).
- **Ping alto pelo Radmin VPN**: no Radmin, veja se a conexão com o amigo é direta ou por *relay*. Por relay, os pacotes passam pelos servidores do Radmin e o ping sobe muito. Antes, o jogo passava também pelo túnel da sala online (TCP), o que somava mais atraso; agora o convidado entra direto quando os dois PCs se enxergam.
- Amigo no elenco jogando ao vivo e títulos dentro do jogo ainda não foram testados com mais de um PC. O plugin do modo carreira pode não mostrar o título nos carros de outros PCs.
- Os bots rodam no PC do anfitrião, então dependem da máquina dele.
- Só o caminho da Epic foi testado. O da Steam usa o mesmo código do Hub, mas não foi testado.
- O placar é lido do jogo pelo plugin em cada PC e confirmado pelos dois; um Hub mal-intencionado poderia mandar outro placar, e aí a scrim fica em disputa.
- Quem perder a senha perde a conta, porque não há recuperação de senha.
