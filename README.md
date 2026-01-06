# Compartilhamento de Arquivos na Rede Local

Este projeto é uma aplicação em Python com interface web, desenvolvida para permitir o compartilhamento de arquivos entre dispositivos conectados à mesma rede local (LAN).

Ao executar o servidor (FastAPI + Uvicorn), a aplicação disponibiliza uma página no navegador que exibe os endereços de acesso (hostname e IPs locais). Assim, outros dispositivos na rede podem acessar a interface para enviar, baixar e remover arquivos, além de visualizar a lista de arquivos compartilhados.

Os arquivos são salvos na pasta [shared/](shared/), com validação do nome e bloqueio de caminhos inválidos. Em caso de conflito de nomes, o sistema cria automaticamente um nome único. A listagem é atualizada em tempo real via Server-Sent Events (com fallback para atualização periódica).

## Requisitos

- [Python 3.13.7](https://www.python.org/downloads/)  (Recomendado)

## Como Usar

### **Baixe o zip ou clone o repositório**

1. Instale as dependências:

   ```
   python -m pip install -r requirements.txt
   ```

2. Execute o programa:

   ```
   python main.py
   ```

Utilize a interface web para operar a aplicação.
